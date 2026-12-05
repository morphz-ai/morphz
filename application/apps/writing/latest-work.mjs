/** One native submission per lane, one pending snapshot per editor. The
 * epoch and request identity stay separate from transport lifetime. */
export class LatestWork {
  active = null;
  pending = new Map();

  constructor(client, limit = 8) {
    this.client = client;
    this.limit = limit;
  }

  submit(scope, id, run, superseded) {
    const old = this.pending.get(scope);
    if (
      this.active?.id === id ||
      [...this.pending.values()].some((job) => job.id === id)
    )
      throw new Error("请求已经提交。");
    if (!old && this.pending.size >= this.limit)
      throw new Error("同时打开的写作页面过多。稍后可再次补全。");
    if (old) {
      old.superseded();
      old.resolve();
    }
    return new Promise((resolve, reject) => {
      this.pending.set(scope, { id, run, superseded, resolve, reject });
      if (this.active?.scope === scope) this.retire(this.active);
      this.advance();
    });
  }

  disconnect(scope, id) {
    const pending = this.pending.get(scope);
    if (pending?.id === id) {
      this.pending.delete(scope);
      pending.superseded();
      pending.resolve();
    }
    if (this.active?.scope === scope && this.active.id === id)
      this.retire(this.active);
  }

  retire(job) {
    if (job.retired) return;
    job.retired = true;
    job.superseded();
    void this.client.cancel(job.id).catch(() => {
      // Native cancellation may race early admission. The same operation
      // still owns the lane and will observe its receipt or terminal state.
    });
  }

  advance() {
    if (this.active || !this.pending.size) return;
    const [scope, job] = this.pending.entries().next().value;
    this.pending.delete(scope);
    const active = { ...job, scope, retired: false };
    this.active = active;
    void (async () => {
      try {
        await job.run(() => active.retired);
        job.resolve();
      } catch (error) {
        job.reject(error);
      } finally {
        this.active = null;
        this.advance();
      }
    })();
  }
}
