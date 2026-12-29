#import "Meter.h"
#include <stdatomic.h>
#include <math.h>

// Single-slot atomic mailbox. Samples stay inside the render callback.
// Atomic integers are lock-free on both macOS targets.
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "requires lock-free metering");
static atomic_uint active;
static atomic_uint levels[18];
typedef struct {
    unsigned owner, stride;
    float coeff[16];
} Meter;
static void initTap(MTAudioProcessingTapRef tap, void *info, void **storage) {
    *storage = info;
}
static void releaseTap(MTAudioProcessingTapRef tap) { free(MTAudioProcessingTapGetStorage(tap)); }
static void prepare(MTAudioProcessingTapRef tap, CMItemCount n, const AudioStreamBasicDescription *format) {
    Meter *m = MTAudioProcessingTapGetStorage(tap);
    m->stride = (format->mFormatFlags & kAudioFormatFlagIsFloat) && format->mBitsPerChannel == 32
        ? format->mBytesPerFrame / 4 : 0;
    for(int k=0;k<16;k++)m->coeff[k]=2*cos(2*M_PI*80*pow(1.38,k)/format->mSampleRate);
}
static void process(MTAudioProcessingTapRef tap, CMItemCount n, MTAudioProcessingTapFlags flags,
                    AudioBufferList *buffers, CMItemCount *read, MTAudioProcessingTapFlags *out) {
    if(MTAudioProcessingTapGetSourceAudio(tap,n,buffers,out,NULL,read)!=noErr){ *read=0;return; }
    Meter *m=MTAudioProcessingTapGetStorage(tap);
    if(!m->stride||m->owner!=atomic_load(&active)||!buffers->mNumberBuffers||*read<1)return;
    AudioBuffer b=buffers->mBuffers[0];
    float *p=b.mData;
    if(!p)return;
    int count=(int)MIN(256,MIN(*read,b.mDataByteSize/4/m->stride));
    if(count<=0)return;
    float peak=0,sum=0,s[16]={0},prev[16]={0};
    for(int i=0;i<count;i++){
        float x=p[i*m->stride];
        peak=fmaxf(peak,fabsf(x));sum+=x*x;
        for(int k=0;k<16;k++){
            float y=x+m->coeff[k]*s[k]-prev[k];
            prev[k]=s[k];s[k]=y;
        }
    }
    for(int k=0;k<18;k++){
        float value=k==16?sqrtf(sum/count):k==17?peak:
            sqrtf(fmaxf(0,s[k]*s[k]+prev[k]*prev[k]-m->coeff[k]*s[k]*prev[k]))*2/count;
        if(m->owner==atomic_load(&active))atomic_store(&levels[k],(unsigned)(fminf(1,value)*65535));
    }
}
void BMResetMeter(void){
    atomic_fetch_add(&active,1);
    for(int i=0;i<18;i++)atomic_store(&levels[i],0);
}
void BMInstallMeter(AVPlayerItem *item, AVAssetTrack *track){
    Meter *state=calloc(1,sizeof(Meter));
    if(!state)return;
    state->owner=atomic_load(&active);
    MTAudioProcessingTapCallbacks cb={kMTAudioProcessingTapCallbacksVersion_0,state,initTap,releaseTap,prepare,NULL,process};
    MTAudioProcessingTapRef tap;
    if(MTAudioProcessingTapCreate(NULL,&cb,kMTAudioProcessingTapCreationFlag_PostEffects,&tap)!=noErr){free(state);return;}
    AVMutableAudioMixInputParameters *input=[AVMutableAudioMixInputParameters audioMixInputParametersWithTrack:track];
    input.audioTapProcessor=tap;
    CFRelease(tap);
    AVMutableAudioMix *mix=[AVMutableAudioMix audioMix];
    mix.inputParameters=@[input];item.audioMix=mix;
}
NSArray<NSNumber *> *BMLevels(void){
    NSMutableArray *result=[NSMutableArray arrayWithCapacity:18];
    for(int i=0;i<18;i++) [result addObject:@(atomic_load(&levels[i])/65535.)];
    return result;
}
