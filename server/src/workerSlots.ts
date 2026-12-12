type ReleaseSlot = () => void;
type ReadCapacity = () => number | undefined;

interface Waiter {
  resolve: (release: ReleaseSlot) => void;
  reject: (error: unknown) => void;
}

interface WorkerQueue {
  active: number;
  waiters: Set<Waiter>;
  readCapacity: ReadCapacity;
}

const workers = new Map<string, WorkerQueue>();

function dispatch(workerId: string, queue: WorkerQueue): void {
  if (queue.waiters.size) {
    let capacity = 1;
    try {
      const configured = queue.readCapacity();
      if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
        capacity = configured;
      }
    } catch (error) {
      for (const waiter of queue.waiters) waiter.reject(error);
      queue.waiters.clear();
    }

    // Set 按加入顺序遍历，先登记占用再唤醒，确保新申请不能抢走交接中的名额。
    for (const waiter of queue.waiters) {
      if (queue.active >= capacity) break;
      queue.waiters.delete(waiter);
      queue.active++;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        queue.active--;
        dispatch(workerId, queue);
      });
    }
  }
  if (queue.active === 0 && queue.waiters.size === 0) workers.delete(workerId);
}

/** 工人配置或状态写入后，立即重新检查已有队列中的等待者。 */
export function notifyWorkerChanged(workerId: string): void {
  const queue = workers.get(workerId);
  if (queue) dispatch(workerId, queue);
}

/** 按工人先进先出地申请执行名额，每次分配时读取最新容量。 */
export function requestWorkerSlot(workerId: string, readCapacity: ReadCapacity) {
  let queue = workers.get(workerId);
  if (!queue) {
    queue = { active: 0, waiters: new Set(), readCapacity };
    workers.set(workerId, queue);
  }
  const current = queue;
  let waiter!: Waiter;
  const ready = new Promise<ReleaseSlot>((resolve, reject) => { waiter = { resolve, reject }; });
  current.waiters.add(waiter);
  dispatch(workerId, current);
  return {
    ready,
    queued: current.waiters.has(waiter),
    cancel() {
      // 已分配的名额由调用方释放，此处只撤销仍在排队的申请。
      if (!current.waiters.delete(waiter)) return false;
      waiter.reject(new Error('已取消申请工人名额'));
      dispatch(workerId, current);
      return true;
    },
  };
}
