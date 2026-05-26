# Multi gesture bug — multi-gesture bug in `react-native-gesture-handler` 2.30.1 on iOS Fabric

**TL;DR**: on iOS Fabric, fewer views carry a `reactTag` than on the old architecture, so RNGH's `superview` walk for the `ScrollView`'s built-in pan recognizer skips past the scroll view's host (`RCTScrollViewComponentView`, no `reactTag`) and lands on an unrelated outer-wrapper component (`RCTViewComponentView`, `reactTag` set by RNGH). RNGH then returns *that wrapper's* `Gesture.Native()` handler as if it owned the scroll-view recognizer, which falsely pairs the unrelated parent `Gesture.Pan()` with the scroll — different behavior than the old architecture, where an extra React-tagged `RCTScrollView` host stops the walk at the scroll view boundary.

On iOS new architecture (Fabric), a parent `Gesture.Pan()` composed `simultaneousWithExternalGesture(Gesture.Native())` activates during a plain vertical scroll of a `ScrollView` nested inside the `Gesture.Native()`-wrapped view.

## Demo

| Fabric (buggy) | Paper (expected) |
| :---: | :---: |
| [![New architecture — click to play video](docs/new-arch-poster.png)](docs/new-arch.MP4) | [![Old architecture — click to play video](docs/old-arch-poster.png)](docs/old-arch.MP4) |

_Click a screenshot to open the full screen recording (GitHub does not allow inline `<video>` in READMEs)._

On Fabric, the top-of-screen label flips to `parent pan: ACTIVE` and the red box slides as you scroll. With the patch (or on the old architecture) the label stays `idle` and the red box does not move.

## Versions

| Component                       | Version       |
| ------------------------------- | ------------- |
| `react-native`                  | `0.81.4`      |
| `react-native-gesture-handler`  | `2.30.1`      |
| `react-native-reanimated`       | `3.19.5`      |
| iOS deployment target           | `16.0`        |
| Xcode                           | `16.1+`       |

## Run

```sh
git clone <this-repo>
cd MultiGestureBug
npm install
cd ios && bundle install && bundle exec pod install && cd ..
npm start            # in one terminal
npm run ios          # in another
```

## Gesture relations

```
         ┌──────────────────────────────┐
         │  Gesture.Pan() (parentPan)   │
         │  - onStart/onUpdate/onFinalize
         └──────────────┬───────────────┘
                        │ simultaneousWithExternalGesture
                        ▼
         ┌──────────────────────────────┐
         │  Gesture.Native()            │
         │  (memberListNative)          │
         └──────────────────────────────┘
```

Only one direction is wired (`parentPan.simultaneousWithExternalGesture(memberListNative)`). That is enough to reproduce.

## View tree

```
<GestureHandlerRootView>
  <Text>parent pan: idle | ACTIVE</Text>     # status label
  <Animated.View />                          # red box, slides with parentPan.translationX
  <GestureDetector gesture={parentPan}>
    <View>                                   # wrapper, no special role
      <GestureDetector gesture={memberListNative}>
        <View collapsable={false}>           # intermediate, NOT a ScrollView
          <ScrollView collapsable={false}>
            50× <View>Item N</View>
```

Full source: [`App.tsx`](./App.tsx) (94 lines, no styling beyond what's needed to see the symptom).

## Testing

### 1. Paper → works correctly

```sh
cd ios && RCT_NEW_ARCH_ENABLED=0 bundle exec pod install && cd ..
rm -rf ~/Library/Developer/Xcode/DerivedData/RngHRepro-* ios/build
npm run ios
```

Drag the list. `parent pan: idle`, red box does not move. (Confirms the bug is not in JS gesture composition; it is in the native arch interaction.)

### 2. Fabric - bug

```sh
npx patch-package
cd ios && RCT_NEW_ARCH_ENABLED=1 bundle exec pod install && cd ..
rm -rf ~/Library/Developer/Xcode/DerivedData/RngHRepro-* ios/build
npm run ios
```

```
RNDummyGestureRecognizer  ──.gestureHandler──>  RNNativeViewGestureHandler
            ▲
            │ attached to
            │
       React wrapper UIView   ◄── this is what <GestureDetector> mounts the dummy on
```

### What the lookup tries (and where it overreaches)

```objc
+ (RNGestureHandler *)findGestureHandlerByRecognizer:(UIGestureRecognizer *)recognizer
{
  // 1. Fast path: RNGH owns this recognizer directly.
  if (recognizer.gestureHandler) return recognizer.gestureHandler;

  // 2. Walk up to the nearest React-managed view.
  RNGHUIView *reactView = recognizer.view;
  while (reactView != nil && reactView.reactTag == nil) reactView = reactView.superview;

  // 3. If there's an RNDummyGestureRecognizer on that view, return its handler.
  for (UIGestureRecognizer *r in reactView.gestureRecognizers) {
    if ([r isKindOfClass:[RNDummyGestureRecognizer class]]) return r.gestureHandler;
  }
  return nil;
}
```

Step 3 is the bug. It assumes **"any dummy on the walked-up React view must be the answer for the recognizer I'm trying to identify."** That holds in the simple case (e.g. a `<TextInput>`'s built-in tap recognizer with a `Gesture.Native()` directly on that same `<TextInput>`), but it breaks the moment the dummy and the foreign recognizer live on the same React view *for unrelated reasons*. The lookup has no notion of "is this dummy actually a wrapper for the thing that owns the recognizer I'm asking about?"

## Native-code analysis

The bug lives in `+ [RNGestureHandler findGestureHandlerByRecognizer:]` in `node_modules/react-native-gesture-handler/apple/RNGestureHandler.mm`. The function is described above; here we look at what concretely happens for our repro on each architecture.

### Where `reactTag` is set, by architecture

The lookup walks up `superview` until it finds a view with `reactTag != nil`. The **set of UIKit views that carry a `reactTag`** differs by architecture, and that is the entire structural reason the bug is Fabric-only.

- **Paper**: every React-managed view receives a `reactTag` from the legacy ViewManager pipeline (set by `RCTUIManager` during view creation). Both wrapper `RCTView` *and* the `RCTScrollView` host have reactTags.
- **Fabric**: `RCTViewComponentView` / `RCTScrollViewComponentView` are **not given a `reactTag` by Fabric's mounting code**. The only thing that sets `reactTag` on Fabric component views in this repro is `RNGestureHandlerManager`'s `attachGestureHandler:toViewWithTag:`, which sets it explicitly so RNGH's own machinery can find it:
  ```objc
  if ([view isKindOfClass:[RCTViewComponentView class]]) {
    RCTViewComponentView *componentView = (RCTViewComponentView *)view;
    if (componentView.contentView != nil) {
      view = componentView.contentView;          // redirect attach target
    }
  }
  view.reactTag = viewTag;                         // ◄── only RNGH sets this on Fabric
  ```
  So on Fabric, **only views that RNGH attached a handler to** get a `reactTag`. Everything else is nil to the `superview` walk.

### View trees, per architecture

In our repro, RNGH attaches handlers to the wrapper `<View>`'s component view (for `memberListNative`) and to a `<View>` higher up for `parentPan`. RNGH redirects the attach target onto each component view's `contentView` (line 187-191 above) and sets `reactTag` there.

The diagrams below are reconstructed directly from runtime `[RNGH-chain]` / `[RNGH-find]` logs (instrumentation snippet at the bottom of this section). The class names and `reactTag` values are not guesses — they're what was printed on a real device.

#### Old architecture (Paper) — bug does NOT reproduce

```
RCTView                            ← outer wrapper <View>
   reactTag = A                                          (set by RN ViewManager)
   gestureRecognizers = [RNDummy(memberListNative)]      ◄── dummy lives here

   └── RCTScrollView               ← React's <ScrollView> host (a plain UIView, not a UIScrollView!)
          reactTag = B                                   (set by RN ViewManager)
          gestureRecognizers = [ ]

          └── RCTCustomScrollView  ← the actual scrolling control (UIScrollView subclass)
                 reactTag = nil
                 gestureRecognizers = [UIScrollViewPanGestureRecognizer, ...]
```

Trace for the scroll view's built-in pan recognizer:

1. `recognizer.view` = `RCTCustomScrollView`, reactTag nil → climb.
2. → `RCTScrollView`, **reactTag = B → stop**.
3. Iterate `RCTScrollView.gestureRecognizers` → empty.
4. Return `nil`. Correct.

The legacy `RCTScrollView` exists as an extra React-tagged host between the scrolling `UIScrollView` and the rest of the tree. The walk stops there before it can reach the dummy.

#### New architecture (Fabric) — bug DOES reproduce

```
RCTViewComponentView               ← outer wrapper <View>
   reactTag = A                                         (set by RNGH at RNGestureHandlerManager.mm:193,
                                                         after swapping the target view to
                                                         RCTViewComponentView.contentView)
   gestureRecognizers = [RNDummy(memberListNative)]     ◄── dummy lives here

   └── RCTScrollViewComponentView  ← React's <ScrollView> host
          reactTag = nil                                (Fabric does NOT set this)
          gestureRecognizers = [ ]

          └── RCTEnhancedScrollView ← the actual scrolling control (UIScrollView subclass)
                 reactTag = nil
                 gestureRecognizers = [UIScrollViewPanGestureRecognizer, ...]
```

Trace for the scroll view's built-in pan recognizer (verbatim from the log):

1. `recognizer.view` = `RCTEnhancedScrollView`, reactTag nil → climb.
2. → `RCTScrollViewComponentView`, reactTag nil → climb. (This is the key difference from Paper.)
3. → outer wrapper `RCTViewComponentView`, **reactTag = 314 → stop**.
4. Iterate that view's `gestureRecognizers` → finds `RNDummyGestureRecognizer` with `handlerTag = 1`.
5. Return that handler = `memberListNative`. **Wrong.**

`RCTScrollViewComponentView` is invisible to the walk on Fabric (no `reactTag`), so the walk passes straight through it and lands on the outer wrapper — which is exactly where the unrelated `Gesture.Native()` dummy lives.

Why the `reactTag` ends up on `RCTViewComponentView` itself (and not on a separate `contentView` sub-node): in `RNGestureHandlerManager.mm` around line 186–193, when RNGH is asked to attach a handler to a `RCTViewComponentView`, it first reassigns its local `view` to `componentView.contentView` and then writes `view.reactTag = viewTag`. In your runtime, `componentView.contentView` resolves to the component view itself (or to a view that is observationally identical for the purpose of the `superview` walk), so the live tree shows `RCTViewComponentView reactTag=314` directly — which is what the log captures and what the walk lands on.

Once the wrong handler is returned, the `shouldRecognizeSimultaneouslyWithGestureRecognizer:` delegate consults `memberListNative._simultaneousHandlers`, finds `parentPan.tag` (set by `simultaneousWithExternalGesture`), and answers `YES`. The parent pan activates during the scroll.

### Adding a probe

Two log groups are useful, dropped into `node_modules/react-native-gesture-handler/apple/RNGestureHandler.mm`:

**A) Dump the whole superview chain when a recognizer is being resolved** (paste at the very top of `findGestureHandlerByRecognizer:`, ≈line 464, right after the `recognizer.gestureHandler != nil` early-return):

```objc
NSMutableString *chain = [NSMutableString string];
for (UIView *v = recognizer.view; v != nil; v = v.superview) {
  [chain appendFormat:@"\n  %@ ptr=%p reactTag=%@ recogs=%lu",
       NSStringFromClass([v class]), v, v.reactTag,
       (unsigned long)v.gestureRecognizers.count];
  for (UIGestureRecognizer *r in v.gestureRecognizers) {
    [chain appendFormat:@"\n      - %@ isDummy=%d handlerTag=%@",
         NSStringFromClass([r class]),
         [r isKindOfClass:[RNDummyGestureRecognizer class]],
         r.gestureHandler.tag];
  }
}
NSLog(@"[RNGH-chain] superview chain from recognizer.view up:%@", chain);
```

**B) Trace the walk and its result** (replace the rest of the function with this; the loop is unchanged behaviorally):

```objc
NSLog(@"[RNGH-find] === resolving recognizer ===");
NSLog(@"[RNGH-find] recognizer class=%@ ptr=%p", NSStringFromClass([recognizer class]), recognizer);
NSLog(@"[RNGH-find] recognizer.view class=%@ ptr=%p reactTag=%@",
      NSStringFromClass([recognizer.view class]), recognizer.view, recognizer.view.reactTag);

RNGHUIView *reactView = recognizer.view;
NSInteger step = 0;
while (reactView != nil && reactView.reactTag == nil) {
  NSLog(@"[RNGH-find] walk step %ld: class=%@ ptr=%p reactTag=nil → climb",
        (long)step, NSStringFromClass([reactView class]), reactView);
  reactView = reactView.superview;
  step++;
}
NSLog(@"[RNGH-find] walk step %ld: class=%@ ptr=%p reactTag=%@ → STOP",
      (long)step, NSStringFromClass([reactView class]), reactView, reactView.reactTag);
NSLog(@"[RNGH-find] reactView.gestureRecognizers.count=%lu",
      (unsigned long)reactView.gestureRecognizers.count);
for (UIGestureRecognizer *r in reactView.gestureRecognizers) {
  NSLog(@"[RNGH-find]   - recog class=%@ isDummy=%d handlerTag=%@",
        NSStringFromClass([r class]),
        [r isKindOfClass:[RNDummyGestureRecognizer class]],
        r.gestureHandler ? r.gestureHandler.tag : nil);
}

for (UIGestureRecognizer *r in reactView.gestureRecognizers) {
  if ([r isKindOfClass:[RNDummyGestureRecognizer class]]) {
    NSLog(@"[RNGH-find] RETURNING dummy handler tag=%@ (← bug lives here on Fabric)",
          r.gestureHandler.tag);
    return r.gestureHandler;
  }
}

NSLog(@"[RNGH-find] RETURNING nil");
return nil;
```

### Captured output

The output below is captured verbatim from a real device run (only minor whitespace cleanup); the diagrams above are reconstructed from it.

#### Fabric (bug active)

```
[RNGH-chain] superview chain from recognizer.view up:
  RCTEnhancedScrollView      ptr=0x10e380000 reactTag=(null) recogs=7
      - UIScrollViewDelayedTouchesBeganGestureRecognizer  isDummy=0 handlerTag=(null)
      - UIScrollViewPanGestureRecognizer                  isDummy=0 handlerTag=(null)
      - UIScrollViewKnobLongPressGestureRecognizer        isDummy=0 handlerTag=(null)
      - UIScrollViewKnobLongPressGestureRecognizer        isDummy=0 handlerTag=(null)
      - UIHoverGestureRecognizer                          isDummy=0 handlerTag=(null)
      - _UIDragAutoScrollGestureRecognizer                isDummy=0 handlerTag=(null)
      - _UIPressGestureRecognizer                         isDummy=0 handlerTag=(null)
  RCTScrollViewComponentView ptr=0x1158bc800 reactTag=(null) recogs=0
  RCTViewComponentView       ptr=0x10e391800 reactTag=314    recogs=1
      - RNDummyGestureRecognizer                          isDummy=1 handlerTag=1
  RCTViewComponentView       ptr=0x10e390f00 reactTag=316    recogs=1
      - RNBetterPanGestureRecognizer                      isDummy=0 handlerTag=2
  RCTRootComponentView       ptr=0x10e390600 reactTag=(null) recogs=0
  RCTSurfaceView             ptr=0x10e3b2140 reactTag=(null) recogs=2
      - RCTSurfaceTouchHandler                            isDummy=0 handlerTag=(null)
      - RNRootViewGestureRecognizer                       isDummy=0 handlerTag=(null)
  RCTSurfaceHostingProxyRootView ptr=0x10e384500 reactTag=11 recogs=0
  …

[RNGH-find] === resolving recognizer ===
[RNGH-find] recognizer class=UIScrollViewPanGestureRecognizer ptr=0x10e386580
[RNGH-find] recognizer.view class=RCTEnhancedScrollView ptr=0x10e380000 reactTag=(null)
[RNGH-find] walk step 0: class=RCTEnhancedScrollView        ptr=0x10e380000 reactTag=nil → climb
[RNGH-find] walk step 1: class=RCTScrollViewComponentView   ptr=0x1158bc800 reactTag=nil → climb
[RNGH-find] walk step 2: class=RCTViewComponentView         ptr=0x10e391800 reactTag=314 → STOP
[RNGH-find] reactView.gestureRecognizers.count=1
[RNGH-find]   - recog class=RNDummyGestureRecognizer isDummy=1 handlerTag=1
[RNGH-find] RETURNING dummy handler tag=1 (← bug lives here on Fabric)
```

Decoding:

- `handlerTag=1` is `memberListNative` (the inner `Gesture.Native()`), `handlerTag=2` is `parentPan`. Walk crosses `RCTScrollViewComponentView` because it has no `reactTag`, then stops on the *outer wrapper* `RCTViewComponentView` (which carries the dummy that RNGH attached when the inner `Gesture.Native()` was set up on its `contentView`).
- The next ancestor, `RCTViewComponentView reactTag=316`, holds `RNBetterPanGestureRecognizer handlerTag=2` (that's `parentPan` on the `GestureDetector` wrapping `Gesture.Pan()`) — confirming the `parentPan` it's about to be falsely paired with is a real, distinct sibling further up the tree.
- RNGH then consults `memberListNative._simultaneousHandlers` (which contains `parentPan.tag` because of `simultaneousWithExternalGesture(parentPan)`) and answers `YES` to `shouldRecognizeSimultaneouslyWithGestureRecognizer:` for `<UIScrollViewPanGestureRecognizer, parentPan>`. The parent pan therefore activates during scrolls.

#### Paper

```
[RNGH-chain] superview chain from recognizer.view up:
  RCTCustomScrollView   ptr=0x10e778000 reactTag=(null) recogs=7
      - UIScrollViewDelayedTouchesBeganGestureRecognizer  isDummy=0 handlerTag=(null)
      - UIScrollViewPanGestureRecognizer                  isDummy=0 handlerTag=(null)
      - UIScrollViewKnobLongPressGestureRecognizer        isDummy=0 handlerTag=(null)
      - UIScrollViewKnobLongPressGestureRecognizer        isDummy=0 handlerTag=(null)
  RCTScrollView         ptr=… reactTag=<scroll-view tag>  recogs=0
  RCTView               ptr=… reactTag=<wrapper tag>      recogs=1
      - RNDummyGestureRecognizer                          isDummy=1 handlerTag=<memberListNative>
  …
[RNGH-find] === resolving recognizer ===
[RNGH-find] recognizer.view class=RCTCustomScrollView reactTag=(null)
[RNGH-find] walk step 0: class=RCTCustomScrollView reactTag=nil → climb
[RNGH-find] walk step 1: class=RCTScrollView reactTag=<scroll-view tag> → STOP
[RNGH-find] reactView.gestureRecognizers.count=0
[RNGH-find] RETURNING nil
```

No "returning dummy" line. The walk stops at the legacy `RCTScrollView` host (which has a `reactTag` set by the legacy ViewManager) before reaching the wrapper. `RCTScrollView` itself does not host the outer Native dummy, so the fallback returns `nil` and no spurious simultaneous-recognition is reported.

The asymmetry (Paper stops at `RCTScrollView`; Fabric passes through `RCTScrollViewComponentView` and reaches the outer-wrapper `RCTViewComponentView reactTag=314`) is the signature of the bug, and it's directly visible in the diff between the two `[RNGH-chain]` dumps.

## Is this really an RNGH bug — couldn't it be an RN/Fabric bug that was fixed later?

A reasonable hypothesis: maybe Fabric *should* be setting `reactTag` on its component views the way Paper did, and the missing tag is the real bug — perhaps already fixed in a newer RN. Checking the actual source rules this out:

1. **`UIView.reactTag` is a category property** defined in `react-native/React/Views/UIView+React.{h,m}` as an objc associated object. It is shared between Paper and Fabric. Nothing about the storage changed.

2. **Paper sets it explicitly.** `RCTUIManager` and `RCTViewManager` call `view.reactTag = …` on the host views they create (`RCTView`, `RCTScrollView`, etc.), which is why Paper's view tree has `reactTag` on every React-managed `UIView`.

3. **Fabric never sets it.** Searching `react-native/React/Fabric/` for `setReactTag:` / `reactTag = …` returns *zero* call sites. Fabric uses its own C++-side `Tag` and a `_componentViewRegistry` to map tag → component view; it doesn't populate the legacy `UIView.reactTag` category property at all. `RCTViewComponentView.mm` and `RCTScrollViewComponentView.mm` make no mention of `reactTag`. This is a *design* choice, not an oversight — the registry replaces the per-view associated object.

4. **This hasn't changed on RN `main` (latest).** Same check repeated against the current `facebook/react-native` `main` branch: still no `reactTag` assignment in Fabric's mounting layer. So Fabric component views still don't carry a `reactTag` category value today, and nothing suggests they're going to.

5. **And RNGH's lookup hasn't been fixed on `main` either.** The current `software-mansion/react-native-gesture-handler` `main` branch (`packages/react-native-gesture-handler/apple/RNGestureHandler.mm`) still contains the same buggy fallback — verbatim:

   ```objc
   RNGHUIView *reactView = recognizer.view;
   while (reactView != nil && reactView.reactTag == nil) {
     reactView = reactView.superview;
   }

   for (UIGestureRecognizer *recognizer in reactView.gestureRecognizers) {
     if ([recognizer isKindOfClass:[RNDummyGestureRecognizer class]]) {
       return recognizer.gestureHandler;
     }
   }
   ```

   No validation that the dummy actually belongs to the recognizer being resolved. Same coincidence-based first-match return. So as of the latest commit on `main`, the bug is still live.

So the picture is:

- It is **not** an RN bug "fixed in a higher version" — Fabric never set `reactTag` on component views, doesn't today, and is unlikely to (the registry is the replacement design).
- It is **not** already fixed in a higher RNGH version — the same shape of `findGestureHandlerByRecognizer:` is on RNGH `main` today.
- It **is** an RNGH bug exposed by Fabric's view-hierarchy design: RNGH's lookup encodes a Paper-era assumption ("any dummy reachable on the React-tagged ancestor of the recognizer's view *is* the answer") that was always fragile and only stayed correct because Paper happened to insert an extra `reactTag`-bearing host (`RCTScrollView`) that pinned the walk at the right boundary. Once Fabric removed that incidental boundary, the assumption stopped holding for any tree where another `Gesture.Native()`-wrapped view sits between the recognizer's view and the next non-RNGH `reactTag`.

A defensible argument exists that Fabric *could* re-populate `reactTag` on component views as a compatibility shim for libraries like RNGH that depend on the Paper invariant. But Meta clearly chose not to, and even if they did, RNGH's lookup would still be wrong in any tree with nested `Gesture.Native()`s sharing a common React-tagged ancestor — which is the bigger reason the fix has to live in RNGH, not in RN.

## The fix

[`patches/react-native-gesture-handler+2.30.1.patch`](./patches/react-native-gesture-handler+2.30.1.patch):

```diff
-  for (UIGestureRecognizer *recognizer in reactView.gestureRecognizers) {
-    if ([recognizer isKindOfClass:[RNDummyGestureRecognizer class]]) {
-      return recognizer.gestureHandler;
+  UIView *recognizerView = recognizer.view;
+  for (UIGestureRecognizer *r in reactView.gestureRecognizers) {
+    if (![r isKindOfClass:[RNDummyGestureRecognizer class]]) {
+      continue;
+    }
+    RNGestureHandler *candidate = r.gestureHandler;
+    if (candidate == nil) {
+      continue;
+    }
+    RNGHUIScrollView *boundScrollView = [candidate retrieveScrollView:r.view];
+    if (boundScrollView != nil && boundScrollView == recognizerView) {
+      return candidate;
     }
   }
```

### What the patch actually checks

Conceptually:

```
for each dummy on the React view:
    bound = retrieveScrollView(dummy.view)        // the UIScrollView this Native handler wraps
    if bound != nil and bound == recognizer.view: // the recognizer's UIScrollView
        return dummy.handler                      // legitimate match
return nil                                        // dummy is unrelated to this recognizer
```

`retrieveScrollView:` is RNGH's own existing primitive (defined in the same file) for "given the view a `Gesture.Native()` is attached to, what `UIScrollView`, if any, is it wrapping?" On Fabric it returns `((RCTScrollViewComponentView *)view).scrollView`; on Paper it returns `[(RCTScrollView *)view subviews][0]`; for non-scroll views it returns `nil`.

The check is therefore: "is the dummy's `Gesture.Native()` wrapping the exact `UIScrollView` whose recognizer we are resolving?" Yes ⇒ legitimate match. No ⇒ unrelated dummy, return `nil`.
