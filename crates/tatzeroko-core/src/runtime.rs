//! The threads a host lends the engine. Each host environment owns its pool,
//! never a global one, so that it can wait for the work under way and join
//! every thread before the library is unloaded.

use std::io;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{Builder, JoinHandle};

use rayon::{ThreadPool, ThreadPoolBuildError, ThreadPoolBuilder};

/// Work was given to a runtime after its shutdown began.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Closed;

impl std::fmt::Display for Closed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the compute runtime is disposed")
    }
}

impl std::error::Error for Closed {}

#[derive(Debug)]
struct State {
    /// Operations admitted and not finished.
    active: u32,
    /// `None` once shutdown began.
    pool: Option<Arc<ThreadPool>>,
    threads: Vec<JoinHandle<()>>,
}

/// A pool of threads that finishes admitted work before it stops.
#[derive(Debug)]
pub struct Runtime {
    state: Mutex<State>,
    drained: Condvar,
    threads: usize,
}

/// Counts an operation until dropped, by a panic too: shutdown waits for it.
struct Admitted<'a>(&'a Runtime);

impl Drop for Admitted<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state();
        state.active -= 1;
        if state.active == 0 {
            self.0.drained.notify_all();
        }
    }
}

impl Runtime {
    /// Starts a runtime; without a count, or for 0, with a thread per core.
    ///
    /// # Errors
    ///
    /// When the system refuses a thread. Those already started are joined.
    pub fn new(threads: Option<usize>) -> Result<Self, ThreadPoolBuildError> {
        let mut handles = Vec::new();
        let built = ThreadPoolBuilder::new()
            .num_threads(threads.unwrap_or(0))
            .spawn_handler(|thread| -> io::Result<()> {
                let name = format!("tatzeroko-runtime-{}", thread.index());
                handles.push(Builder::new().name(name).spawn(|| thread.run())?);
                Ok(())
            })
            .build();
        match built {
            Ok(pool) => Ok(Self {
                threads: pool.current_num_threads(),
                state: Mutex::new(State {
                    active: 0,
                    pool: Some(Arc::new(pool)),
                    threads: handles,
                }),
                drained: Condvar::new(),
            }),
            Err(error) => {
                join(handles);
                Err(error)
            }
        }
    }

    /// Threads the runtime started.
    #[must_use]
    pub fn threads(&self) -> usize {
        self.threads
    }

    /// Operations under way.
    #[must_use]
    pub fn active(&self) -> u32 {
        self.state().active
    }

    /// Whether shutdown began.
    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.state().pool.is_none()
    }

    /// Runs an operation on the pool and waits for it.
    ///
    /// # Errors
    ///
    /// When the runtime is shut down.
    pub fn run<R: Send>(&self, operation: impl FnOnce() -> R + Send) -> Result<R, Closed> {
        // `admitted` is dropped after `pool`, so shutdown drops the last one.
        let (admitted, pool) = {
            let mut state = self.state();
            let pool = Arc::clone(state.pool.as_ref().ok_or(Closed)?);
            state.active += 1;
            (Admitted(self), pool)
        };
        let result = pool.install(operation);
        drop(pool);
        drop(admitted);
        Ok(result)
    }

    /// Refuses new work, waits for the work under way and joins the threads.
    /// Does nothing the second time.
    pub fn shutdown(&self) {
        let (pool, threads) = {
            let mut state = self.state();
            let pool = state.pool.take();
            let mut state = self
                .drained
                .wait_while(state, |state| state.active != 0)
                .unwrap_or_else(PoisonError::into_inner);
            (pool, std::mem::take(&mut state.threads))
        };
        drop(pool);
        join(threads);
    }

    /// The state stays consistent under a panic: each change is one step.
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Waits for threads to end; one that panicked has ended.
fn join(threads: Vec<JoinHandle<()>>) {
    for thread in threads {
        let _ = thread.join();
    }
}

#[cfg(test)]
mod tests {
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::Barrier;
    use std::thread;

    use super::{Closed, Runtime};

    #[test]
    fn shutdown_waits_for_the_work_under_way() {
        let runtime = Runtime::new(Some(2)).expect("threads");
        let (entered, release) = (Barrier::new(3), Barrier::new(3));
        thread::scope(|scope| {
            let work = |result| {
                let (runtime, entered, release) = (&runtime, &entered, &release);
                scope.spawn(move || {
                    runtime.run(|| {
                        entered.wait();
                        release.wait();
                        result
                    })
                })
            };
            let (first, second) = (work(1), work(2));
            entered.wait();
            assert_eq!(runtime.active(), 2);

            let shutdown = scope.spawn(|| runtime.shutdown());
            while !runtime.is_closed() {
                thread::yield_now();
            }
            assert_eq!(runtime.run(|| ()), Err(Closed));
            assert!(!shutdown.is_finished());

            release.wait();
            assert_eq!(first.join().expect("no panic"), Ok(1));
            assert_eq!(second.join().expect("no panic"), Ok(2));
        });
        assert_eq!(runtime.active(), 0);
        runtime.shutdown();
    }

    #[test]
    fn work_that_panics_does_not_block_shutdown() {
        let runtime = Runtime::new(Some(1)).expect("a thread");
        let panicked = catch_unwind(AssertUnwindSafe(|| {
            runtime.run(|| panic!("a defect in an operation"))
        }));
        assert!(panicked.is_err());
        assert_eq!(runtime.active(), 0);
        assert_eq!(runtime.run(|| 1), Ok(1));
        runtime.shutdown();
    }

    /// Describe classes are read in parallel on the runtime's threads, as
    /// `tatzeroko-node`'s `describeObjects` reads them.
    fn describe_texts() -> Vec<String> {
        (0..256)
            .map(|i| format!("global class O{i} {{\n    global String F{i};\n}}"))
            .collect()
    }

    #[test]
    fn parallel_work_keeps_the_order_of_its_inputs() {
        let runtime = Runtime::new(Some(4)).expect("threads");
        let texts = describe_texts();
        let described = runtime
            .run(|| crate::facts::describe_all(&texts))
            .expect("open");
        let names: Vec<_> = described
            .into_iter()
            .map(|described| described.expect("a class").name)
            .collect();
        let expected: Vec<_> = (0..256).map(|i| format!("O{i}")).collect();
        assert_eq!(names, expected);
        runtime.shutdown();
    }

    #[test]
    fn a_panic_on_a_parallel_worker_reaches_the_caller_and_spares_the_runtime() {
        use rayon::prelude::*;

        let runtime = Runtime::new(Some(4)).expect("threads");
        let texts = describe_texts();
        let panicked = catch_unwind(AssertUnwindSafe(|| {
            runtime.run(|| {
                texts
                    .par_iter()
                    .enumerate()
                    .map(|(i, text)| {
                        assert!(i != 200, "a defect while reading one class");
                        crate::facts::describe(text)
                    })
                    .collect::<Vec<_>>()
            })
        }));
        assert!(panicked.is_err());
        assert_eq!(runtime.active(), 0);
        assert_eq!(
            runtime
                .run(|| crate::facts::describe_all(&texts).len())
                .expect("open"),
            256
        );
        runtime.shutdown();
        assert_eq!(runtime.run(|| ()), Err(Closed));
    }
}
