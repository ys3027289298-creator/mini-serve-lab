
// 数据库迁移：版本链、幂等、回滚、并发锁
export function createMigrator({ now = () => Date.now() } = {}) {
  const steps = [];
  let version = 0;
  let lock = null;
  const applied = [];
  return {
    add(up, down) {
      steps.push({ up, down, id: steps.length + 1 });
      return this;
    },
    get version() { return version; },
    // 迁移要幂等：同一版本跑两次不能重复施加
    upTo(target) {
      if (target < version) return { ok: false, reason: 'downgrade_needs_down' };
      const ran = [];
      while (version < target) {
        const s = steps[version];
        if (!s) return { ok: false, reason: 'missing_step', at: version + 1 };
        s.up();
        version++;
        applied.push({ id: s.id, dir: 'up', at: now() });
        ran.push(s.id);
      }
      return { ok: true, ran };
    },
    downTo(target) {
      if (target > version) return { ok: false, reason: 'upgrade_needs_up' };
      const ran = [];
      while (version > target) {
        const s = steps[version - 1];
        if (!s || !s.down) return { ok: false, reason: 'no_down', at: version };
        s.down();
        version--;
        applied.push({ id: s.id, dir: 'down', at: now() });
        ran.push(s.id);
      }
      return { ok: true, ran };
    },
    // 并发迁移要拿锁，拿不到就放弃而不是并行跑
    tryLock(owner) {
      if (lock !== null) return { ok: false, holder: lock };
      lock = owner;
      return { ok: true };
    },
    release(owner) {
      if (lock !== owner) return false;
      lock = null;
      return true;
    },
    history() { return [...applied]; },
  };
}
