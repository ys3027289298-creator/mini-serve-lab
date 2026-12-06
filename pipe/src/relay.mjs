
// 流式转发管道：有界缓冲 + 水位背压 + 两端就绪才关闭
// 三个关键数：容量 capacity、水位 high/low、关闭判定 isCloseable
import { createHash } from 'node:crypto';

function toBuffer(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

// 水位：高水位取容量一半左右——背压信号在途有延迟，必须在打满之前留一半余量；
// 低水位用来迟滞，否则贴着高水位来回抖，吞吐白白损耗
export function pickWatermarks(capacity, { high, low } = {}) {
  if (!(capacity > 0)) throw new Error('capacity 必须为正数');
  const highWm = high ?? Math.max(1, Math.ceil(capacity / 2));
  const lowWm = low ?? Math.max(0, Math.floor(highWm / 2));
  if (!(highWm > 0 && highWm <= capacity)) throw new Error('高水位必须落在 (0, capacity]');
  if (!(lowWm < highWm)) throw new Error('低水位必须低于高水位');
  return { high: highWm, low: lowWm };
}

// 关闭判定：上游已结束、缓冲（含下游已取走但未确认的在途块）排空、下游确认全部到达
// 只看上游结束就关，最后一块还在缓冲区里，必然丢
export function isCloseable({ ended, buffered, inFlight }) {
  return ended === true && buffered === 0 && inFlight === 0;
}

// 有界缓冲 + 背压的转发管道
export function createRelay({ capacity = 1 << 16, highWatermark, lowWatermark } = {}) {
  if (!(capacity > 0)) throw new Error('capacity 必须为正数');
  const { high: highWm, low: lowWm } = pickWatermarks(capacity, {
    high: highWatermark,
    low: lowWatermark,
  });

  const queue = [];                 // 等下游取走的块 { id, data }
  const inflight = new Map();       // 下游已取走、未 ack 的块 id -> 字节数
  const spaceWaiters = [];          // 等缓冲空位的上游写
  const dataWaiters = [];           // 等数据的下游
  const drainWaiters = [];          // 等恢复信号的上游
  const closeWaiters = [];
  const listeners = { pause: [], resume: [], close: [], error: [] };

  let seq = 0;
  let queuedBytes = 0;              // 队列里的字节
  let heldBytes = 0;                // 队列 + 在途未 ack，即实际占着的内存
  let peakBuffered = 0;
  let paused = false;
  let ended = false;
  let closed = false;
  let errored = null;

  function emit(type, arg) {
    for (const cb of listeners[type]) cb(arg);
  }

  function tryClose() {
    if (closed || !isCloseable({ ended, buffered: heldBytes, inFlight: inflight.size })) return;
    closed = true;
    while (closeWaiters.length) closeWaiters.shift().resolve();
    while (dataWaiters.length) dataWaiters.shift().resolve();
    emit('close');
  }

  // 只唤醒队首一个生产者：promise 是异步兑现的，连醒多个会在同一份余量上超额入队
  function flushSpace() {
    if (!spaceWaiters.length) return;
    const w = spaceWaiters[0];
    if (heldBytes === 0 || heldBytes + w.size <= capacity) {
      spaceWaiters.shift();
      w.resolve();
    }
  }

  function evaluateHigh() {
    if (!paused && heldBytes >= highWm) {
      paused = true;
      emit('pause');
    }
  }

  function evaluateLow() {
    if (paused && heldBytes <= lowWm) {
      paused = false;
      while (drainWaiters.length) drainWaiters.shift().resolve();
      emit('resume');
    }
  }

  return {
    // 上游写：超硬容量就等，所以即使生产者不理背压信号，内存也打不穿
    // 返回 false 表示已到高水位，守规矩的生产者此时该 waitDrain()
    async write(chunk) {
      if (errored) throw errored;
      if (ended) throw new Error('上游已 end，不能再写');
      const data = toBuffer(chunk);
      if (data.length === 0) return !paused;
      if (heldBytes !== 0 && heldBytes + data.length > capacity) {
        await new Promise((resolve, reject) => {
          spaceWaiters.push({ size: data.length, resolve, reject });
        });
        if (errored) throw errored;
        if (ended) throw new Error('等待空位期间管道已结束');
      }
      const id = ++seq;
      queue.push({ id, data });
      queuedBytes += data.length;
      heldBytes += data.length;
      peakBuffered = Math.max(peakBuffered, heldBytes);
      while (dataWaiters.length) dataWaiters.shift().resolve();
      evaluateHigh();
      evaluateLow();
      return !paused;
    },

    // 上游半关闭：只是声明不再写，真正关闭要等下游把缓冲消费并确认完
    end() {
      if (ended) return this.whenClosed();
      ended = true;
      tryClose();
      return this.whenClosed();
    },

    // 下游取一块；无数据返回 null，是否彻底结束看 closed
    read() {
      const item = queue.shift();
      if (!item) return null;
      queuedBytes -= item.data.length;
      inflight.set(item.id, item.data.length);
      return item;
    },

    // 下游确认一块处理完，内存这一刻才算释放
    ack(id) {
      const size = inflight.get(id);
      if (size === undefined) return false;
      inflight.delete(id);
      heldBytes -= size;
      evaluateLow();
      flushSpace();
      tryClose();
      return true;
    },

    // 管道出错：等待中的写全部失败，读侧看到 closed 收尾，不能让任何一侧挂死
    destroy(err) {
      errored = err ?? new Error('relay destroyed');
      ended = true;
      closed = true;
      while (spaceWaiters.length) spaceWaiters.shift().reject(errored);
      while (drainWaiters.length) drainWaiters.shift().reject(errored);
      while (dataWaiters.length) dataWaiters.shift().resolve();
      while (closeWaiters.length) closeWaiters.shift().reject(errored);
      emit('error', errored);
      emit('close');
    },

    waitDrain() {
      if (!paused || closed || errored) return Promise.resolve();
      return new Promise((resolve, reject) => drainWaiters.push({ resolve, reject }));
    },

    waitReadable() {
      if (queue.length || closed) return Promise.resolve();
      return new Promise((resolve) => dataWaiters.push({ resolve }));
    },

    whenClosed() {
      if (closed) {
        // destroy 后关闭带有错误原因，晚到的等待者同样收到失败
        return errored ? Promise.reject(errored) : Promise.resolve();
      }
      return new Promise((resolve, reject) => closeWaiters.push({ resolve, reject }));
    },

    on(event, cb) {
      if (!listeners[event]) throw new Error(`未知事件: ${event}`);
      listeners[event].push(cb);
      return this;
    },

    // 整段转发给 sink，返回字节数与摘要；同一段流跑两次摘要必须一致
    async pipeTo(sink) {
      const hash = createHash('sha256');
      let bytes = 0;
      for (;;) {
        const item = this.read();
        if (item) {
          await sink(item.data);
          hash.update(item.data);
          bytes += item.data.length;
          this.ack(item.id);
        } else if (closed) {
          break;
        } else {
          await this.waitReadable();
        }
      }
      return { bytes, digest: hash.digest('hex') };
    },

    get state() {
      return {
        capacity,
        highWatermark: highWm,
        lowWatermark: lowWm,
        buffered: heldBytes,
        queuedBytes,
        inFlight: inflight.size,
        peakBuffered,
        paused,
        ended,
        closed,
      };
    },
  };
}
