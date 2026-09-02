function createLatencyTrace() {
  const marks = Object.create(null);
  return { mark(name) { marks[name] = Date.now(); }, markAt(name, value) { marks[name] = value; }, get(name) { return marks[name]; }, toJSON() { return { ...marks }; } };
}

function logLatency(log, trace, label) {
  const t = trace?.toJSON?.() || {};
  const names = ['t1', 't2', 't3', 't4', 't5', 't6', 't7a', 't7b'];
  if (!names.every(name => Number.isFinite(t[name]))) return;
  const span = (a, b) => t[b] - t[a];
  log('INFO', `[延迟测量] ${label} | T1-T2=${span('t1', 't2')}ms T2-T3=${span('t2', 't3')}ms T3-T4=${span('t3', 't4')}ms T4-T5=${span('t4', 't5')}ms T5-T6=${span('t5', 't6')}ms T6-T7a=${span('t6', 't7a')}ms T7a-T7b=${span('t7a', 't7b')}ms T1-T7b=${t.t7b - t.t1}ms`);
}

module.exports = { createLatencyTrace, logLatency };
