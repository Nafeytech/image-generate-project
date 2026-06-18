export function createQueue({ delayMs = 2500 } = {}) {
  const tasks = [];
  let running = false;

  function pump() {
    if (running) return;
    running = true;
    (async () => {
      while (tasks.length) {
        const t = tasks.shift();
        try {
          t.resolve(await t.fn());
        } catch (err) {
          t.reject(err);
        }
        if (tasks.length) await sleep(delayMs);
      }
      running = false;
    })();
  }

  return {
    enqueue(fn) {
      return new Promise((resolve, reject) => {
        tasks.push({ fn, resolve, reject });
        pump();
      });
    },
    size() {
      return tasks.length;
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
