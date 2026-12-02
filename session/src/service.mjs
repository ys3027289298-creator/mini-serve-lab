
// 会话服务：把「稳定会话 id + 设备指纹 + 最多两个会话」接成一条请求链路。
//
// 关键边界：
//   login()  —— 登录时生成唯一 sessionId（顺带绑定设备指纹），一个会话生命周期
//               内只此一次；
//   request()—— 每次请求只做 touch 续期，sessionId 原样回传，绝不轮换；
//   logout()/logoutAll() —— 只有主动登出（或过期）才让 id 失效。
//
// 时间与随机源全部可注入，配合 replay.mjs 可把同一串请求重放两次并逐拍比对
// 登录状态向量。

import { createSessions } from './session.mjs';
import { deviceFingerprint, loadOrCreateInstallIdentity, createMemoryInstallStorage } from './fingerprint.mjs';

export function createSessionService({
  ttlMs = 1000,
  maxPerUser = 2,
  now = () => Date.now(),
  sessions,
  bindIp = false, // 题目反例：按 IP 绑定会在 WiFi↔移动网络切换时误踢，默认关闭
  installStorage = createMemoryInstallStorage(),
} = {}) {
  const store = sessions ?? createSessions({ ttlMs, maxPerUser, now });

  // 登录：换取新会话 id。device = { hardware:{model,osVersion,...}, installId? }
  // 未显式给 installId 时，从安装存储 load-or-create（首次启动生成、重装才变）。
  function login(userId, device = {}) {
    let installId = device.installId;
    let installCreated = false;
    if (!installId) {
      const idn = loadOrCreateInstallIdentity({ storage: device.installStorage ?? installStorage, now });
      installId = idn.installId;
      installCreated = idn.created;
    }
    const hardware = device.hardware ?? { model: device.model ?? 'unknown', osVersion: device.osVersion ?? 'unknown' };
    const fingerprint = deviceFingerprint({ hardware, installId });
    const sessionId = store.create(userId, {
      deviceFingerprint: fingerprint,
      hardware,
      installId,
      ip: device.ip ?? null,
      dc: device.dc ?? null,
    });
    return {
      sessionId,
      userId,
      deviceFingerprint: fingerprint,
      installId,
      installCreated,
      // 登录态在登录这一刻就是成立的；后续每拍 request 的裁决都必须与这里一致地稳定
      authenticated: true,
    };
  }

  // 每拍请求：校验 + 滑动续期。返回纯数据登录状态，便于重放逐拍比对。
  function request(sessionId, req = {}) {
    const s = store.peek(sessionId);
    if (!s) return { authenticated: false, reason: 'session-invalid', sessionId: sessionId ?? null };

    // IP 绑定是显式 opt-in 的反例策略：开启后网络切换即判失效（见 bench 对照）。
    if (bindIp && req.ip !== undefined && s.ip !== null && req.ip !== s.ip) {
      return {
        authenticated: false,
        reason: 'ip-changed',
        sessionId,
        userId: s.userId,
        expectedIp: s.ip,
        actualIp: req.ip,
      };
    }

    const renewed = store.touch(sessionId); // 只续期，id 不变
    if (!renewed) return { authenticated: false, reason: 'expired', sessionId };

    // 可选：把最近看到的 IP/机房记到会话上（不参与默认裁决）
    if (req.ip !== undefined) s.ip = req.ip;
    if (req.dc !== undefined) s.dc = req.dc;

    return {
      authenticated: true,
      reason: null,
      userId: renewed.userId,
      sessionId: renewed.sessionId, // === 入参 sessionId：身份恒定
      deviceFingerprint: renewed.deviceFingerprint,
    };
  }

  function logout(sessionId) {
    return store.destroy(sessionId);
  }

  function logoutAll(userId) {
    return store.destroyAll(userId);
  }

  function count(userId) {
    return store.count(userId);
  }

  return { login, request, logout, logoutAll, count, store, bindIp };
}
