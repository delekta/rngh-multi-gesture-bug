import React from 'react';
import { ScrollView, Text, View } from 'react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';

export default function App() {
  const [parentActive, setParentActive] = React.useState(false);
  const translateX = useSharedValue(0);

  const parentPan = React.useMemo(
    () =>
      Gesture.Pan()
        .onStart(() => {
          runOnJS(setParentActive)(true);
        })
        .onUpdate(e => {
          translateX.value = e.translationX;
        })
        .onFinalize(() => {
          translateX.value = 0;
          runOnJS(setParentActive)(false);
        }),
    [translateX],
  );

  const memberListNative = React.useMemo(() => Gesture.Native(), []);

  React.useMemo(() => {
    parentPan.simultaneousWithExternalGesture(memberListNative);
  }, [parentPan, memberListNative]);

  const redBoxStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View style={{ paddingTop: 60, padding: 16 }}>
        <Text style={{ fontSize: 16, fontWeight: '600' }}>
          {`parent pan: ${parentActive ? 'ACTIVE' : 'idle'}`}
        </Text>
      </View>

      <Animated.View
        style={[
          {
            position: 'absolute',
            top: 110,
            left: 16,
            width: 60,
            height: 60,
            backgroundColor: 'red',
            zIndex: 1,
          },
          redBoxStyle,
        ]}
      />

      <GestureDetector gesture={parentPan}>
        <View style={{ flex: 1, marginTop: 80 }}>
          <GestureDetector gesture={memberListNative}>
            <View style={{ flex: 1 }} collapsable={false}>
              <ScrollView collapsable={false}>
                {Array.from({ length: 50 }).map((_, i) => (
                  <View
                    key={i}
                    style={{
                      height: 60,
                      backgroundColor: '#ccc',
                      margin: 4,
                      justifyContent: 'center',
                      paddingHorizontal: 16,
                    }}>
                    <Text style={{ fontSize: 16 }}>{`Item ${i + 1}`}</Text>
                  </View>
                ))}
              </ScrollView>
            </View>
          </GestureDetector>
        </View>
      </GestureDetector>
    </GestureHandlerRootView>
  );
}
