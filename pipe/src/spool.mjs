
// 对照方案：无界缓冲 + 落盘。写永不阻塞，代价是磁盘空间和一次落盘/回读的 I/O
// 接口与 relay 保持一致，bench 里同驱动跑两者，按吞吐和资源占用排序
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function toBuffer(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

// 落盘管道：每块一个临时文件，spoolDir 可注入（测试里指到空目录，隔离脏数据）
// 全异步 I/O：同步读写不让出事件循环，等待中的下游会被饿死
export async function createSpoolRelay({ spoolDir } = {}) {
  const dir = spoolDir ?? await mkdtemp(join(tmpdir(), 'relay-spool-'));
  if (spoolDir) await mkdir(spoolDir, { recursive: true });
  const files = new Map();         // id -> { file, bytes }，ack 后删除
  const queue = [];                // 等下游取走的 id
  const inflight = new Set();
  const dataWaiters = [];
  const closeWaiters = [];

  let seq = 0;
  let ended = false;
  let closed = false;
  let bytesWritten = 0;
  let peakDisk = 0;
  let diskUsed = 0;

  function tryClose() {
    if (closed || !ended || queue.length || inflight.size) return;
    closed = true;
    while (closeWaiters.length) closeWaiters.shift().resolve();
    while (dataWaiters.length) dataWaiters.shift().resolve();
  }

  return {
    // 无背压：写永远立刻兑现；内存不涨，涨的是磁盘
    async write(chunk) {
      if (ended) throw new Error('上游已 end，不能再写');
      const data = toBuffer(chunk);
      if (data.length === 0) return true;
      const id = ++seq;
      const file = join(dir, `chunk-${id}.bin`);
      await writeFile(file, data);
      files.set(id, { file, bytes: data.length });
      queue.push(id);
      bytesWritten += data.length;
      diskUsed += data.length;
      peakDisk = Math.max(peakDisk, diskUsed);
      while (dataWaiters.length) dataWaiters.shift().resolve();
      return true;
    },

    end() {
      if (ended) return this.whenClosed();
      ended = true;
      tryClose();
      return this.whenClosed();
    },

    // 回读一次；内存里只驻留当前这一块
    async read() {
      const id = queue.shift();
      if (id === undefined) return null;
      const { file } = files.get(id);
      const data = await readFile(file);
      inflight.add(id);
      return { id, data };
    },

    async ack(id) {
      if (!inflight.delete(id)) return false;
      const rec = files.get(id);
      if (rec) {
        diskUsed -= rec.bytes;
        await rm(rec.file);
        files.delete(id);
      }
      tryClose();
      return true;
    },

    waitReadable() {
      if (queue.length || closed) return Promise.resolve();
      return new Promise((resolve) => dataWaiters.push({ resolve }));
    },

    whenClosed() {
      if (closed) return Promise.resolve();
      return new Promise((resolve) => closeWaiters.push({ resolve }));
    },

    async pipeTo(sink) {
      const hash = createHash('sha256');
      let bytes = 0;
      for (;;) {
        const item = await this.read();
        if (item) {
          await sink(item.data);
          hash.update(item.data);
          bytes += item.data.length;
          await this.ack(item.id);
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
        spoolDir: dir,
        queued: queue.length,
        inFlight: inflight.size,
        bytesWritten,
        diskUsed,
        peakDisk,
        ended,
        closed,
      };
    },
  };
}
