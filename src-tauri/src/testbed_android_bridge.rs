//! JNI entry points called by `app.bilimusic.plugins.TestbedLaunch` before
//! Tauri starts. Builds without the debug-only `plugin-testbed` feature keep
//! normal startup behavior and ignore the Intent extra.

#[cfg(feature = "plugin-testbed")]
use jni::JavaVM;
use jni::{
    JNIEnv,
    objects::{JClass, JString},
};
#[cfg(feature = "plugin-testbed")]
use std::sync::OnceLock;

#[cfg(feature = "plugin-testbed")]
static JAVA_VM: OnceLock<JavaVM> = OnceLock::new();
#[cfg(feature = "plugin-testbed")]
static LAUNCH_CLASS: OnceLock<jni::objects::GlobalRef> = OnceLock::new();

/// Shared VM handle and class reference for calling back into `TestbedLaunch`
/// on Android exit. The class reference comes from the Java call into
/// `recordLaunch`, where the app class loader is active.
#[cfg(feature = "plugin-testbed")]
pub(crate) fn exit_target() -> Option<(&'static JavaVM, &'static jni::objects::GlobalRef)> {
    Some((JAVA_VM.get()?, LAUNCH_CLASS.get()?))
}

#[cfg(feature = "plugin-testbed")]
fn remember_target(env: &mut JNIEnv<'_>, class: &JClass<'_>) {
    if let Ok(vm) = env.get_java_vm() {
        let _ = JAVA_VM.set(vm);
    }
    if LAUNCH_CLASS.get().is_none()
        && let Ok(global) = env.new_global_ref(class)
    {
        let _ = LAUNCH_CLASS.set(global);
    }
}

#[cfg(feature = "plugin-testbed")]
fn string(env: &mut JNIEnv<'_>, value: &JString<'_>) -> Option<String> {
    env.get_string(value).ok().map(String::from)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_bilimusic_plugins_TestbedLaunch_recordLaunch(
    mut env: JNIEnv<'_>,
    class: JClass<'_>,
    launch_id: JString<'_>,
    package_name: JString<'_>,
    data_dir: JString<'_>,
) {
    #[cfg(feature = "plugin-testbed")]
    {
        remember_target(&mut env, &class);
        let launch_id = string(&mut env, &launch_id).unwrap_or_default();
        let package_name = string(&mut env, &package_name).unwrap_or_default();
        let data_dir = string(&mut env, &data_dir).unwrap_or_default();
        crate::testbed::android_record_launch(&launch_id, &package_name, &data_dir);
    }
    #[cfg(not(feature = "plugin-testbed"))]
    {
        let _ = (&mut env, &class, &launch_id, &package_name, &data_dir);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_bilimusic_plugins_TestbedLaunch_deliverLaunch(
    mut env: JNIEnv<'_>,
    class: JClass<'_>,
    launch_id: JString<'_>,
    package_name: JString<'_>,
    data_dir: JString<'_>,
) {
    #[cfg(feature = "plugin-testbed")]
    {
        remember_target(&mut env, &class);
        let launch_id = string(&mut env, &launch_id).unwrap_or_default();
        let package_name = string(&mut env, &package_name).unwrap_or_default();
        let data_dir = string(&mut env, &data_dir).unwrap_or_default();
        crate::testbed::android_deliver_launch(&launch_id, &package_name, &data_dir);
    }
    #[cfg(not(feature = "plugin-testbed"))]
    {
        let _ = (&mut env, &class, &launch_id, &package_name, &data_dir);
    }
}
