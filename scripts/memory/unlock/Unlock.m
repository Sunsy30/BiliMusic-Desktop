#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
static void waitFor(double s){
 NSDate *end=[NSDate dateWithTimeIntervalSinceNow:s];
 while(end.timeIntervalSinceNow>0){
 @autoreleasepool{
  NSEvent *e=[NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:.02] inMode:NSDefaultRunLoopMode dequeue:YES];
  if(e)[NSApp sendEvent:e]; [NSApp updateWindows];
 }}
}
static NSPanel *panel(int width,int height) {
 NSPanel *p=[[NSPanel alloc] initWithContentRect:NSMakeRect(80,100,width,height) styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
 p.releasedWhenClosed=NO; p.hidesOnDeactivate=NO; p.opaque=NO; p.backgroundColor=NSColor.clearColor; p.hasShadow=NO;
 return p;
}
@interface Target:NSObject
@property int hits;
@end
@implementation Target
-(void)unlock:(id)sender { self.hits++; }
@end
int main(int argc,char **argv) {@autoreleasepool{
 [NSApplication sharedApplication]; [NSApp finishLaunching];
 NSString *origin=[NSString stringWithUTF8String:argv[1]];
 NSPanel *lyrics=panel(720,176);
 WKWebView *v=[[WKWebView alloc]initWithFrame:lyrics.contentView.bounds];lyrics.contentView=v;
 [v loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:[origin stringByAppendingString:@"?window=lyrics"]]]];
 lyrics.ignoresMouseEvents=YES;[lyrics orderFrontRegardless]; waitFor(2);
 puts("baseline");fflush(stdout);
 NSPanel *p=panel(64,28);
 Target *target=[Target new];
 if(strcmp(argv[2],"native")==0){
   NSButton *button=[NSButton buttonWithTitle:@"解锁" target:target action:@selector(unlock:)];
   button.frame=p.contentView.bounds; button.accessibilityLabel=@"解锁悬浮歌词";
   [p.contentView addSubview:button]; [button performClick:nil];
   printf("hit=%d keyable=%d ax=%d\n",target.hits,p.canBecomeKeyWindow,button.isAccessibilityElement);
 }else{
   WKWebView *w=[[WKWebView alloc]initWithFrame:p.contentView.bounds];p.contentView=w;
   [w loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:[origin stringByAppendingString:@"?window=lyrics-unlock"]]]];
 }
 [p orderFrontRegardless];waitFor(5);
 puts("active");fflush(stdout);waitFor(.2);
 [p close];[lyrics close]; (void)target;
}return 0;}
