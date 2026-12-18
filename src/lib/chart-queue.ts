/**
 * 看板卡片的浏览器侧并发闸门。
 *
 * 一屏可能有很多张卡：如果不限并发，首屏会同时把十几个查询打向服务端/源库。
 * 这里全页共用一个队列（最多 3 个在飞），筛选变化时旧请求会被 abort 并移出队列。
 */
const MAX_CONCURRENT = 3;

type Waiter = {
  run: () => void;
};

const queue: Waiter[] = [];
let active = 0;

function abortError(): Error {
  const e = new Error("Aborted");
  e.name = "AbortError";
  return e;
}

function pump(): void {
  while (active < MAX_CONCURRENT && queue.length > 0) {
    const waiter = queue.shift()!;
    waiter.run();
  }
}

export function enqueueChartRequest<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      const i = queue.indexOf(waiter);
      if (i >= 0) queue.splice(i, 1);
      settled = true;
      reject(abortError());
    };
    const finish = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const waiter: Waiter = {
      run: () => {
        if (settled) {
          pump();
          return;
        }
        active++;
        void task()
          .then((value) => {
            if (!settled) {
              settled = true;
              resolve(value);
            }
          })
          .catch((e) => {
            if (!settled) {
              settled = true;
              reject(e);
            }
          })
          .finally(() => {
            active--;
            finish();
            pump();
          });
      },
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    queue.push(waiter);
    pump();
  });
}
