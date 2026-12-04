export class IntervalScheduler {
  #tasks = [];
  #controller = null;
  #timers = [];
  #active = new Set();
  #parentSignal = null;
  #onParentAbort = null;
  #stopping = null;

  add(task) {
    if (!task || typeof task.run !== 'function' || !Number.isFinite(task.everyMs) || task.everyMs <= 0) return;
    this.#tasks.push({ everyMs: task.everyMs, run: task.run });
  }

  start(parentSignal) {
    if (this.#controller || this.#stopping) return;
    const controller = new AbortController();
    this.#controller = controller;
    if (parentSignal?.aborted) {
      void this.stop();
      return;
    }
    if (parentSignal) {
      this.#parentSignal = parentSignal;
      this.#onParentAbort = () => { void this.stop(); };
      parentSignal.addEventListener('abort', this.#onParentAbort, { once: true });
    }
    for (const task of this.#tasks) {
      let running = false;
      this.#timers.push(setInterval(() => {
        if (running || controller.signal.aborted) return;
        running = true;
        let work;
        work = Promise.resolve()
          .then(() => task.run(controller.signal))
          .catch(() => {})
          .then(() => {
            running = false;
            this.#active.delete(work);
          });
        this.#active.add(work);
      }, task.everyMs));
    }
  }

  async stop() {
    if (this.#stopping) return this.#stopping;
    const controller = this.#controller;
    if (!controller) return;
    this.#controller = null;
    controller.abort();
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    if (this.#parentSignal && this.#onParentAbort) {
      this.#parentSignal.removeEventListener('abort', this.#onParentAbort);
    }
    this.#parentSignal = null;
    this.#onParentAbort = null;
    const stopping = Promise.all([...this.#active]).then(() => undefined);
    this.#stopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.#stopping === stopping) this.#stopping = null;
    }
  }
}
