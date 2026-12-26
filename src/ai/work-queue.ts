"use strict";

function createAiQueue() {
  const pending = [];
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.length) {
        // ponytail: small in-process queue; use a heap only if queue size becomes material.
        pending.sort((a,b)=>a.priority-b.priority);
        const job = pending.shift();
        try { job.resolve(await job.work()); }
        catch (error) { job.reject(error); }
      }
    } finally { running = false; }
  }
  return function enqueue<T>(work:()=>Promise<T>, priority=2):Promise<T> {
    const result = new Promise<T>((resolve,reject)=>pending.push({work,priority,resolve,reject}));
    queueMicrotask(drain);
    return result;
  };
}

module.exports = { createAiQueue };
