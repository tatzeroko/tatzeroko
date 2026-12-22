//! How calls from JavaScript enter the addon's objects: never after a panic,
//! with a panic turned into an error.
//!
//! Node-API cannot carry a panic: one that reaches it aborts the process,
//! and with it every editor feature the language server gives. So each call
//! runs under `catch_unwind`. What a panic interrupted may be half-changed,
//! so the objects the call held refuse every later call; the host replaces
//! them. This covers panics only: a stack overflow, an allocation failure or
//! a panic while unwinding still aborts, as it does in any Rust program.
//!
//! A JavaScript callback a call makes, such as a question's schema, could
//! call into the object the call is reading. napi-rs (3.17 and later) tracks
//! each object's borrows as `RefCell` does and refuses such a call when
//! either side changes the object, so that needs nothing here.

use std::any::Any;
use std::cell::OnceCell;
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::{Error, Result};

// Containment needs panics to unwind; with `panic = "abort"` they would end
// the process before `catch_unwind` saw them.
#[cfg(panic = "abort")]
compile_error!("the addon contains panics by unwinding: build it with panic = \"unwind\"");

/// What every call into one object checks first: why it refuses calls from
/// now on, if it does, as it was disposed or a call panicked.
#[derive(Default)]
pub(crate) struct Calls(OnceCell<String>);

impl Calls {
    /// Refuses every later call with `reason`, unless one is refused already.
    pub(crate) fn refuse(&self, reason: &str) {
        let _ = self.0.set(reason.to_owned());
    }

    fn check(&self) -> Result<()> {
        match self.0.get() {
            Some(reason) => Err(Error::from_reason(reason.clone())),
            None => Ok(()),
        }
    }
}

/// Runs `work` as one call into `objects`, after checking that each accepts
/// it. A panic in `work` becomes an error and poisons every one of them.
pub(crate) fn contain<const N: usize, T>(
    objects: [&Calls; N],
    work: impl FnOnce() -> Result<T>,
) -> Result<T> {
    for calls in objects {
        calls.check()?;
    }
    // Nothing `work` touched is read after a panic: its objects refuse calls.
    catch_unwind(AssertUnwindSafe(work)).unwrap_or_else(|payload| {
        let reason = format!("the Apex engine panicked: {}", panic_message(&*payload));
        for calls in objects {
            calls.refuse(&reason);
        }
        Err(Error::from_reason(reason))
    })
}

/// What `panic!` was given, when it was text.
fn panic_message(payload: &(dyn Any + Send)) -> &str {
    if let Some(message) = payload.downcast_ref::<&str>() {
        return message;
    }
    payload
        .downcast_ref::<String>()
        .map_or("(no message)", String::as_str)
}

/// The name fault-injection builds panic on, wherever `fault_point` is called.
#[cfg(feature = "fault-injection")]
const FAULT: &str = "tatzeroko-fault-injection";

/// Panics when `name` is the fault name, in builds with the
/// `fault-injection` feature; does nothing otherwise. Tests use it to reach
/// containment and recovery through real panics.
#[cfg_attr(not(feature = "fault-injection"), inline)]
pub(crate) fn fault_point(name: &str) {
    #[cfg(feature = "fault-injection")]
    assert!(name != FAULT, "injected fault");
    #[cfg(not(feature = "fault-injection"))]
    let _ = name;
}
