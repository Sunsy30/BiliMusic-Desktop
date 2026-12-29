//! Standalone capture lab. Same native parent for both sources, no account or app plugins.
#[cfg(not(any(windows, target_os = "macos")))]
fn main() {
    eprintln!("Use the Windows lab host");
}
#[cfg(any(windows, target_os = "macos"))]
fn main() {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::io::BufRead;
    use tauri::{Manager, WebviewBuilder, WebviewUrl, WindowBuilder};
    let native = std::env::args().any(|a| a == "--native");
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "app.bilimusic.m22capture".into();
    tauri::Builder::default().register_uri_scheme_protocol("lab",move|_,_|{
        let html=if native {"WASAPI shared. Use terminal commands."} else {r#"<button onclick="this.disabled=true;let a=new AudioContext(),o=a.createOscillator(),g=a.createGain();o.frequency.value=997;g.gain.value=.025;o.connect(g).connect(a.destination);o.start()">Start Web Audio 997 Hz</button>"#};
        tauri::http::Response::builder().header("Content-Type","text/html").body(html.as_bytes().to_vec()).unwrap()
    }).setup(move |app|{
        let parent=WindowBuilder::new(app,"capture").title("M22 capture").inner_size(640.,360.).build()?;
        std::thread::spawn(move||{
            let _stream=if native{
                let dev=cpal::default_host().default_output_device().expect("default output");
                eprintln!("endpoint {:?}",dev.description().map(|x|x.name().to_owned()));
                let config=dev.default_output_config().unwrap();
                assert_eq!(config.sample_format(),cpal::SampleFormat::F32);
                let step=997.0/config.sample_rate() as f32;
                let channels=config.channels() as usize;
                let mut phase=0f32;
                let errors=std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
                let stream=dev.build_output_stream(&config.config(),move|buf:&mut [f32],_|{
                    for frame in buf.chunks_exact_mut(channels){
                        frame.fill(0.025*(phase*std::f32::consts::TAU).sin());
                        phase=(phase+step).fract();
                    }
                },move|_|{errors.fetch_add(1,std::sync::atomic::Ordering::Relaxed);},None).unwrap();
                stream.play().unwrap();Some(stream)
            }else{None};
            let mut generation=0;
            let mut view:Option<tauri::Webview>=None;
            for line in std::iter::once("attach".into()).chain(std::io::stdin().lock().lines().map_while(Result::ok)){
                match line.trim(){
                    "attach" if view.is_none()=>{
                        generation+=1;
                        let child=WebviewBuilder::new(format!("lab-{generation}"),WebviewUrl::External("lab://localhost/".parse().unwrap()));
                        view=Some(parent.add_child(child,tauri::LogicalPosition::new(0.,0.),tauri::LogicalSize::new(640.,360.)).unwrap());
                    }
                    "remove"=>if let Some(v)=view.take(){v.close().unwrap()},
                    "show"=>parent.show().unwrap(),
                    "hide"=>parent.hide().unwrap(),
                    "exit"=>break,
                    _=>eprintln!("attach remove hide show status exit"),
                }
                println!("pid={} native={native} command={line} generation={generation} attached={} visible={:?}",std::process::id(),view.is_some(),parent.is_visible());
                #[cfg(windows)]
                println!("HWND={:?}",parent.hwnd());
            }
            parent.app_handle().exit(0);
        });
        Ok(())
    }).run(context).unwrap();
}
