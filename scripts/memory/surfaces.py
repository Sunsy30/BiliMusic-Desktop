"""S3 controlled layer experiments inside a disposable R60 Mac build.

These surfaces are synthetic. The full-resolution text layer is never scaled.
No scene or switch is registered in a shipping client.
"""
import json
import sys
from mac import Run

INSTALL = """
(() => {
  const stage = document.createElement('div');
  stage.style.cssText='position:fixed;inset:0;isolation:isolate;overflow:hidden;background:#182030;z-index:100000';
  stage.inert=true;
  const text=document.createElement('p');
  text.textContent='夜色与微光 · 01:24';
  text.style.cssText='position:absolute;left:40%;top:48%;font-size:30px;color:white;z-index:5';
  const tile=document.createElement('canvas');
  tile.width=tile.height=256;
  const paint=tile.getContext('2d');
  const g=paint.createLinearGradient(0,0,256,256);
  g.addColorStop(0,'#1989b5');g.addColorStop(1,'#fb9149');
  paint.fillStyle=g;paint.fillRect(0,0,256,256);
  const url=tile.toDataURL();
  let frame, stats;
  window.stopLayers=()=>{
    cancelAnimationFrame(frame);
    stage.querySelectorAll('canvas').forEach(c=>{c.width=c.height=0});
    stage.replaceChildren();stage.remove();
    return !stage.isConnected && !stage.childElementCount;
  };
  window.startLayers=(kind,variant)=>{
    stopLayers();
    document.body.append(stage);
    stage.append(text);
    const width=stage.clientWidth,height=stage.clientHeight;
    function backdrop(){
      const layer=document.createElement('div');
      layer.className='lyrics-backdrop';
      layer.style.cssText='position:absolute;inset:0;overflow:hidden;z-index:0';
      const img=new Image();
      img.className='ready';img.src=url;
      img.style.cssText='position:absolute;left:50%;top:50%;width:256px;height:256px;opacity:.32;filter:blur(22px) saturate(1.25);transform:translate(-50%,-50%) scale('+Math.max(width,height)*1.4/256+')';
      layer.append(img);stage.append(layer);
      return layer;
    }
    const layer=backdrop();
    if(kind==='reuse'&&!variant)backdrop();
    if(kind==='group'&&!variant)layer.style.willChange='transform';
    function surface(dpr){
      const c=document.createElement('canvas');
      c.width=Math.round(width*dpr);c.height=Math.round(height*dpr);
      c.style.cssText='position:absolute;inset:0;width:100%;height:100%;opacity:.6';
      stage.append(c);
      const ctx=c.getContext('2d');ctx.scale(dpr,dpr);
      ctx.drawImage(tile,0,0,width,height);
      return ctx;
    }
    const ctx=surface(kind==='pixels'&&variant?1:devicePixelRatio);
    if(kind==='transition'){
      const old=surface(devicePixelRatio).canvas;old.style.opacity='0';
      if(variant){old.width=old.height=0;old.remove()}
    }
    if(kind==='covered'){
      const mask=document.createElement('div');
      mask.style.cssText='position:absolute;inset:0;background:#183354';
      stage.append(mask);
    }
    let last=0;
    stats={width,height,dpr:devicePixelRatio,frames:[],paints:0};
    function tick(t){
      if(last && stats.frames.length<300)stats.frames.push(t-last);
      last=t;
      if(kind!=='covered'||!variant){
        ctx.clearRect(0,0,width,height);
        ctx.fillStyle='#70e0e0';ctx.beginPath();
        ctx.arc(width/2+Math.sin(t/750)*80,height*.4,80,0,Math.PI*2);
        ctx.fill();stats.paints++;
      }
      frame=requestAnimationFrame(tick);
    }
    frame=requestAnimationFrame(tick);
    return true;
  };
  window.layers=()=>({...stats,visible:!document.hidden,
    text:parseFloat(getComputedStyle(text).fontSize),
    layers:stage.querySelectorAll('img').length,
    surfaces:Array.from(stage.querySelectorAll('canvas'),c=>[c.width,c.height,getComputedStyle(c).opacity])});
  return true;
})()
"""


def measure(executable, output, cases, hold):
    with Run(executable, output) as run:
        run.home()
        assert run.js(INSTALL)
        run.wait('before', 5)
        for kind in cases:
            for pair in ('AA', 'AB'):
                for index in range(5):
                    for pos, mode in enumerate(pair[::1 if index % 2 == 0 else -1]):
                        args = json.dumps([kind, mode == 'B'])
                        assert run.js('startLayers(...' + args + ')')
                        meta = dict(kind=kind, pair=pair, index=index, pos=pos, mode=mode)
                        run.wait('active', 5, **meta)
                        data = run.js('layers()')
                        assert data['visible'] and data['text'] == 30 and len(data['frames']) >= 30
                        assert len(data['surfaces']) == 1 + (kind == 'transition' and mode == 'A')
                        assert (data['paints'] == 0) == (kind == 'covered' and mode == 'B')
                        run.sample('stable', data=data, **meta)
                        assert run.js('stopLayers()')
                        run.sample('exit', **meta)
            run.wait('released', hold, kind=kind)


if __name__ == '__main__':
    measure(sys.argv[1], sys.argv[2], ['reuse', 'group', 'pixels', 'transition', 'covered'], 120)
