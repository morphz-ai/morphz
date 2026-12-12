// No global input, permission prompts or real application data.
#import "../macos.m"
#define main helper_entry
#import "../helper.m"
#undef main
#import <assert.h>
int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        assert(MZHardwareCounters().count==4);
        MZControlLedger *ledger=MZLedger();
        NSDictionary *a=@{@"window":@"one",@"app":@"测试 A",@"title":@"月报"};
        NSDictionary *b=@{@"window":@"two",@"app":@"测试 B",@"title":@"草稿"};
        NSDictionary *start=@{@"keys":@1}, *changed=@{@"keys":@2};
        assert([[ledger beforeCapture:@"one" epoch:nil] isEqual:@""] && ledger.summary.count==0);
        NSString *one=[ledger check:a mode:@"agent" epoch:nil counters:start expected:nil];
        NSString *two=[ledger check:b mode:@"agent" epoch:nil counters:@{} expected:nil];
        assert(one && two && ![one isEqual:two]);
        assert([ledger.summary.firstObject[@"mode"] isEqual:@"agent"]);
        Menu *controller=[Menu new];
        NSMenu *menu=[NSMenu new];
        [controller menuNeedsUpdate:menu];
        NSMenuItem *take=[menu itemWithTitle:@"在这台 Mac 上接管"];
        assert(take && [take.representedObject[@"window"] isEqual:@"one"]);
        assert([menu itemWithTitle:@"Agent 控制中 · 测试 A · 月报"]);
        // Passive viewing keeps the HID baseline intact.
        assert([ledger check:a mode:@"agent" epoch:nil counters:nil expected:nil]);
        assert(![ledger check:a mode:@"agent" epoch:nil counters:changed expected:one]);
        assert([ledger.summary.firstObject[@"mode"] isEqual:@"local"]);
        assert(![ledger mode:@"human" window:@"one"]);
        assert(![ledger mode:@"agent" window:@"one"]);
        assert(![ledger beforeCapture:@"one" epoch:nil]);
        assert(![ledger check:a mode:@"agent" epoch:nil counters:changed expected:nil]);
        assert([ledger check:b mode:@"agent" epoch:nil counters:@{} expected:two]);
        [controller toggleWindow:take]; // a stale menu cannot return control
        [controller menuNeedsUpdate:menu];
        assert([menu itemWithTitle:@"本机操作中 · 测试 A · 月报"]);
        [controller toggleWindow:[menu itemWithTitle:@"结束本机操作"]];
        assert([ledger.summary.firstObject[@"mode"] isEqual:@"agent"]);
        assert(![ledger check:a mode:@"agent" epoch:nil counters:changed expected:one]);
        NSString *fresh=[ledger check:a mode:@"agent" epoch:nil counters:changed expected:nil];
        assert(fresh && ![fresh isEqual:one]);
        [ledger mode:@"human" window:@"one"];
        assert(![ledger check:a mode:@"agent" epoch:nil counters:nil expected:fresh]);
        NSString *human=[ledger check:a mode:@"human" epoch:@"first" counters:changed expected:nil];
        assert(human && [ledger toggle:@"one" revision:human]);
        assert(![ledger check:a mode:@"human" epoch:nil counters:changed expected:human]);
        assert([ledger toggle:@"one" revision:ledger.summary.firstObject[@"revision"]]);
        assert(![ledger check:a mode:@"human" epoch:@"first" counters:changed expected:nil]);
        assert([ledger check:a mode:@"human" epoch:@"second" counters:changed expected:nil]);
        [ledger expire:NSProcessInfo.processInfo.systemUptime+13];
        assert([ledger.summary.firstObject[@"mode"] isEqual:@"paused"]);
        [ledger mode:@"stopped" window:@"one"];
        assert(ledger.summary.count==1);
        assert(![ledger check:a mode:@"human" epoch:nil counters:changed expected:human]);
        [ledger expire:NSProcessInfo.processInfo.systemUptime+601];
        assert(ledger.summary.count==0);
        puts("macOS: control labels, local takeover, physical activity, stale frames, isolation and expiry passed");
    }
}
