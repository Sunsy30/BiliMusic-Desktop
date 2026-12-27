//! Process-tree containment for the hidden minimal testbed.
//!
//! The Windows Job Object keeps a kill-on-close limit so worker processes and
//! their children exit with the testbed host, including after a strong kill or
//! a crash. The handle is intentionally kept open for the host's lifetime.

use super::profile::{EXIT_INIT, TestbedError};

#[cfg(target_os = "windows")]
pub(crate) fn contain_process_tree() -> Result<(), TestbedError> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle, RawHandle};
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
        std::mem::forget(OwnedHandle::from_raw_handle(job.0 as RawHandle));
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
