"""Run in an isolated, clean worktree. Never sign or distribute the probe executable."""
import os, subprocess as sp, sys
from pathlib import Path
source=Path('src-tauri/src')
dest=Path(sys.argv[1]).resolve()
assert not dest.exists() and sys.platform=='darwin'
assert not sp.check_output(['git','status','--porcelain','--','src-tauri'])
env=dict(os.environ,TAURI_CONFIG='{"identifier":"app.bilimusic.m17qa","productName":"M17QA"}',
         BILIMUSIC_BUILD_NUMBER='1', TAURI_ENV_PLATFORM='darwin', CARGO_INCREMENTAL='0', CARGO_BUILD_JOBS='3')
files={}
def edit(name,extra,anchor='',insert='',after=''):
    path=source/name
    old=path.read_text()
    if anchor:
        assert old.count(anchor)==1
    new=(old.replace(anchor,insert+anchor+after) if anchor else old)+'\n'+extra
    # Change only this test build. The distributed binary has no environment override.
    if name == 'tray_player.rs':
        timer='tokio::time::sleep(std::time::Duration::from_secs(30)).await;'
        assert new.count(timer) <= 1
        new=new.replace(timer, """let grace = match std::env::var("M17_GRACE").as_deref() {
            Ok("0") => 0, Ok("120") => 120, _ => 30
        };
        tokio::time::sleep(std::time::Duration::from_secs(grace)).await;""")
    files[path]=(old,new)
    path.write_text(new)
if '--reuse' not in sys.argv:
    sp.run(['node_modules/.bin/vite','build'],env=env,check=True)
try:
    # Only build the rlib linked into the executable. Skip unused mobile cdylib/staticlib.
    manifest=source.parent/'Cargo.toml'
    old=manifest.read_text()
    new=old.replace('["staticlib", "cdylib", "rlib"]','["rlib"]')
    files[manifest]=(old,new)
    manifest.write_text(new)
    edit('lib.rs','mod m17 {\n'+Path('scripts/memory/probe.rs').read_text()+'\n}',
         'diagnostics.startup_step(Step::NativeReady, Outcome::Succeeded);','m17::start(app.handle().clone());\n')
    edit('tray_player.rs','''pub(crate) fn probe_panel(app:&AppHandle,open:bool)->tauri::Result<()> {
        if !open {return perform(app,Action::Dismiss)}
        toggle_panel(app,tauri::PhysicalPosition::new(400.,50.),tauri::Rect{
            position:tauri::LogicalPosition::new(200.,20.).into(),
            size:tauri::LogicalSize::new(24.,24.).into()})
    }''')
    edit('floating_lyrics.rs','',
         'fn floating_lyrics_unlock_ready(\n    window: WebviewWindow,\n    document: String,\n) -> Result<(), String> {',
         after='\n    if std::env::var_os("M17_NO_ACK").is_some() { return Err("injected".into()); }')
    edit('interface/drawing_budget.rs','''pub(crate) fn probe_budget()->(usize,u64) {
        let b=budget_guard(); (b.windows.len(),b.total_bytes)
    }''')
    edit('interface/local_music.rs','''pub(crate) fn probe_signal(app:&tauri::AppHandle,path:PathBuf){
        let db=app.state::<Database>();
        let session=crate::infrastructure::database::account_session(&db.0.lock().unwrap()).unwrap();
        let r=import::scan(&db,&session,std::iter::once(Some(path)),false,0,|_|{}).unwrap();
        assert_eq!(r.failed,0);
    }''')
    sp.run(['cargo','build','--release','--locked','--features','tauri/custom-protocol','--bin','bilimusic-desktop'],cwd='src-tauri',env=env,check=True)
    sp.run(['cp','src-tauri/target/release/bilimusic-desktop',dest],check=True)
finally:
    for path,(old,new) in files.items():
        if path.read_text()==new:
            path.write_text(old)
        else:
            print('Concurrent edit; inspect',path)
