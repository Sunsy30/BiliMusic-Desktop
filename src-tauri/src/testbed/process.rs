//! Process-tree containment for the hidden minimal testbed.
//!
//! The Windows Job Object keeps a kill-on-close limit so worker processes and
//! their children exit with the testbed host, including after a strong kill or
//! a crash. The handle is intentionally kept open for the host's lifetime.

use super::profile::{EXIT_INIT, EXIT_INTERNAL, TestbedError};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
};

pub(crate) use super::contract::EXIT_PARENT_GONE;

/// A PID can be recycled between polls. Hold a non-inheritable handle to the
/// original process and check its signalled state, even for exit code 259.
#[derive(Debug)]
pub(crate) struct ParentProcess(OwnedHandle);

impl ParentProcess {
    pub(crate) fn open(pid: u32) -> Result<Self, TestbedError> {
        let gone = TestbedError::new(EXIT_PARENT_GONE, "testbed parent process exited");
        // SAFETY: OpenProcess returns a fresh handle on success. Transfer its
        // sole ownership to OwnedHandle for cleanup on all exit paths.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.map_err(|error| {
            if error.code() == ERROR_INVALID_PARAMETER.to_hresult() {
                gone
            } else {
                TestbedError::new(EXIT_INIT, "unable to monitor testbed parent process")
            }
        })?;
        let parent = Self(unsafe { OwnedHandle::from_raw_handle(handle.0) });
        if !parent.is_alive()? {
            return Err(gone);
        }
        Ok(parent)
    }

    pub(crate) fn is_alive(&self) -> Result<bool, TestbedError> {
        // SAFETY: the borrow keeps the handle open for this non-blocking wait.
        match unsafe { WaitForSingleObject(HANDLE(self.0.as_raw_handle()), 0) } {
            WAIT_TIMEOUT => Ok(true),
            WAIT_OBJECT_0 => Ok(false),
            _ => Err(TestbedError::new(
                EXIT_INTERNAL,
                "unable to check testbed parent process",
            )),
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn contain_process_tree() -> Result<(), TestbedError> {
    use windows::{
        Win32::{
            Foundation::CloseHandle,
            System::{
                JobObjects::{
                    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                    SetInformationJobObject,
                },
                Threading::GetCurrentProcess,
            },
        },
        core::PCWSTR,
    };

    unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null())
            .map_err(|_| TestbedError::new(EXIT_INIT, "unable to create testbed process job"))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        );
        if configured
            .and_then(|()| AssignProcessToJobObject(job, GetCurrentProcess()))
            .is_err()
        {
            let _ = CloseHandle(job);
            return Err(TestbedError::new(
                EXIT_INIT,
                "unable to contain testbed process tree",
            ));
        }
        // Closing the last handle terminates every process in the job. Leak
        // this handle so it is closed by the OS only when the host exits.
        std::mem::forget(OwnedHandle::from_raw_handle(job.0));
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn contain_process_tree() -> Result<(), TestbedError> {
    Err(TestbedError::new(
        EXIT_INIT,
        "testbed process containment is only supported on Windows",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::{Command, Stdio};

    #[test]
    fn monitor_observes_parent_exit_even_with_still_active_exit_code() {
        // Keep the process alive via stdin until the monitor is attached.
        let mut child = Command::new("cmd.exe")
            .args(["/D", "/Q"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .expect("start parent fixture");
        let parent = ParentProcess::open(child.id()).expect("open parent");
        assert!(parent.is_alive().expect("running"));
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"exit 259\r\n")
            .unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(259));
        assert!(!parent.is_alive().expect("exited"));
        assert_eq!(
            ParentProcess::open(child.id()).unwrap_err().exit_code,
            EXIT_PARENT_GONE
        );
    }

    #[test]
    fn invalid_process_id_reports_parent_loss() {
        // OpenProcess returns ERROR_INVALID_PARAMETER for PID zero.
        assert_eq!(
            ParentProcess::open(0).unwrap_err().exit_code,
            EXIT_PARENT_GONE
        );
    }
}
