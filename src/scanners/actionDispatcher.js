class ActionDispatcher {
  constructor(maxRegularConcurrency = 3) { this.maxRegularConcurrency = Math.max(1, maxRegularConcurrency); this.regularQueue = []; this.regularActive = 0; }
  dispatchUrgent(task) { return Promise.resolve().then(task); }
  dispatchRegular(task) { return new Promise((resolve, reject) => { this.regularQueue.push({ task, resolve, reject }); this.drain(); }); }
  drain() { while (this.regularActive < this.maxRegularConcurrency && this.regularQueue.length) { const item = this.regularQueue.shift(); this.regularActive++; Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => { this.regularActive--; this.drain(); }); } }
}
module.exports = ActionDispatcher;
