import { rcp } from '@kit.RemoteCommunicationKit';
import { image } from '@kit.ImageKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BusinessError } from '@kit.BasicServicesKit';

// The media service needs native image data; the React <img> is independent.
// Keep one decoded cover and reject late responses after a track change.
export class Artwork {
  private generation: number = 0;
  private request: rcp.Session | null = null;
  private pixels: image.PixelMap | null = null;

  private reading: image.PixelMap | undefined = undefined;

  beginRead(pixels: image.PixelMap | undefined): void { this.reading = pixels; }

  endRead(): void {
    const pixels = this.reading;
    this.reading = undefined;
    if (pixels && pixels !== this.pixels) pixels.release().catch(() => {});
  }

  clear(): void {
    this.generation += 1;
    this.request?.close();this.request=null;
    if (this.pixels && this.reading !== this.pixels) this.pixels.release().catch(() => {});
    this.pixels = null;
  }

  async load(value: string | undefined, install: (pixels: image.PixelMap) => Promise<void>): Promise<void> {
    this.clear();
    const url = value?.trim().replace(/^\/\//, 'https://').replace(/^http:\/\//, 'https://');
    if (!url || !url.startsWith('https://')) return;
    const generation = this.generation;
    const request=rcp.createSession();this.request=request;
    let source: image.ImageSource | null = null;
    let pixels: image.PixelMap | null = null;
    let stage: string = 'request';
    try {
      const headers: rcp.RequestHeaders = {'Referer':'https://www.bilibili.com/','User-Agent':'Mozilla/5.0 BiliMusic'};
      const configuration: rcp.Configuration = {transfer:{timeout:{connectMs:5000,transferMs:10000}}};
      const limit = 4 * 1024 * 1024;
      const chunks: ArrayBuffer[] = [];
      let size = 0;
      const query = new rcp.Request(url,'GET',headers,undefined,undefined,undefined,configuration);
      query.destination = (chunk: ArrayBuffer): void => {
        if (generation !== this.generation || chunk.byteLength > limit - size) {
          size = -1;
          chunks.length = 0;
          if (this.request === request) { this.request = null; request.close(); }
          throw new Error('cover cancelled or too large');
        }
        if (chunk.byteLength > 0) { chunks.push(chunk); size += chunk.byteLength; }
      };
      const response = await request.fetch(query);
      if (generation !== this.generation || response.statusCode !== 200 || size <= 0) return;
      const bytes = new ArrayBuffer(size);
      const buffer = new Uint8Array(bytes);
      let at = 0;
      for (const chunk of chunks) { buffer.set(new Uint8Array(chunk), at); at += chunk.byteLength; }
      chunks.length = 0;
      stage='decode';
      source = image.createImageSource(bytes);
      const info = await source.getImageInfo();
      const scale = Math.min(1, 384 / Math.max(info.size.width, info.size.height));
      stage='pixels';
      pixels = await source.createPixelMap({ desiredSize: {
        width: Math.max(1, Math.round(info.size.width * scale)), height: Math.max(1, Math.round(info.size.height * scale))
      } });
      if (generation !== this.generation) return;
      stage='publish';
      this.pixels = pixels;
      pixels = null;
      await install(this.pixels);
    } catch (error) {
      // Artwork must not stop audio, and URLs/credentials never enter the log.
      if (generation === this.generation) hilog.warn(0xB110, 'BiliMusicPlayer', 'Artwork failed; stage=%{public}s code=%{public}d',stage,(error as BusinessError).code ?? -1);
    } finally {
      if(this.request===request){this.request=null;request.close();}
      await pixels?.release().catch(() => {});
      await source?.release().catch(() => {});
    }
  }
}
