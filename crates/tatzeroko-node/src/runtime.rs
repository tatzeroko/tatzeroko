use std::sync::{Arc, Condvar, Mutex};

use napi::{Error, Result, Status};
use rayon::ThreadPool;

struct State {
    closed: bool,
    active: usize,
    pool: Option<Arc<ThreadPool>>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

/// A per-Node-environment execution pool. The pool is deliberately not global:
/// its owner can drain and join every worker before the addon is unloaded.
pub(crate) struct RuntimeInner {
    state: Mutex<State>,
    drained: Condvar,
    threads: u32,
}

impl RuntimeInner {
    pub(crate) fn new(threads: Option<u32>) -> Result<Arc<Self>> {
        let mut handles = Vec::new();
        let mut builder = rayon::ThreadPoolBuilder::new();
        if let Some(threads) = threads.filter(|threads| *threads > 0) {
            builder = builder.num_threads(threads as usize);
        }
        let pool = match builder
            .spawn_handler(|thread| {
                let handle = std::thread::Builder::new()
                    .name(format!("tatzeroko-runtime-{}", thread.index()))
                    .spawn(|| thread.run())?;
                handles.push(handle);
                Ok(())
            })
            .build()
        {
            Ok(pool) => Arc::new(pool),
            Err(error) => {
                for thread in handles {
                    let _ = thread.join();
                }
                return Err(Error::new(Status::GenericFailure, error.to_string()));
            }
        };
        let count = pool.current_num_threads() as u32;
        Ok(Arc::new(Self {
            state: Mutex::new(State {
                closed: false,
                active: 0,
                pool: Some(pool),
                threads: handles,
            }),
            drained: Condvar::new(),
            threads: count,
        }))
    }

    pub(crate) fn threads(&self) -> u32 {
        self.threads
    }

    pub(crate) fn active(&self) -> u32 {
        self.state.lock().expect("runtime state poisoned").active as u32
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.state.lock().expect("runtime state poisoned").closed
    }

    pub(crate) fn run<R: Send>(&self, operation: impl FnOnce() -> R + Send) -> Result<R> {
        let pool = {
            let mut state = self.state.lock().expect("runtime state poisoned");
            if state.closed {
                return Err(Error::new(
                    Status::GenericFailure,
                    "the compute runtime is disposed",
                ));
            }
            state.active += 1;
            Arc::clone(state.pool.as_ref().expect("open runtime has a pool"))
        };
        let result = pool.install(operation);
        let mut state = self.state.lock().expect("runtime state poisoned");
        state.active -= 1;
        if state.active == 0 {
            self.drained.notify_all();
        }
        Ok(result)
    }

    pub(crate) fn shutdown(&self) {
        let (pool, threads) = {
            let mut state = self.state.lock().expect("runtime state poisoned");
            if state.closed {
                return;
            }
            state.closed = true;
            while state.active != 0 {
                state = self.drained.wait(state).expect("runtime state poisoned");
            }
            (state.pool.take(), std::mem::take(&mut state.threads))
        };
        drop(pool);
        for thread in threads {
            let _ = thread.join();
        }
    }
}

impl Drop for RuntimeInner {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::RuntimeInner;
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn admits_concurrent_operations_and_drains_before_shutdown() {
        let runtime = RuntimeInner::new(Some(2)).expect("runtime");
        let entered = Arc::new(Barrier::new(3));
        let release = Arc::new(Barrier::new(3));
        let first_runtime = Arc::clone(&runtime);
        let first_entered = Arc::clone(&entered);
        let first_release = Arc::clone(&release);
        let first = thread::spawn(move || {
            first_runtime
                .run(|| {
                    first_entered.wait();
                    first_release.wait();
                    1
                })
                .expect("first operation")
        });
        let second_runtime = Arc::clone(&runtime);
        let second_entered = Arc::clone(&entered);
        let second_release = Arc::clone(&release);
        let second = thread::spawn(move || {
            second_runtime
                .run(|| {
                    second_entered.wait();
                    second_release.wait();
                    2
                })
                .expect("second operation")
        });

        entered.wait();
        for _ in 0..100 {
            if runtime.active() == 2 {
                break;
            }
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(runtime.active(), 2);

        let shutdown_runtime = Arc::clone(&runtime);
        let shutdown = thread::spawn(move || shutdown_runtime.shutdown());
        release.wait();

        assert_eq!(first.join().expect("first thread"), 1);
        assert_eq!(second.join().expect("second thread"), 2);
        shutdown.join().expect("shutdown thread");
        assert_eq!(runtime.active(), 0);
        assert!(runtime.run(|| ()).is_err());
    }
}
