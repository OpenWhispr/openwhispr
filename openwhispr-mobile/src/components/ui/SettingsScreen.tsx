import React from 'react';
import { ScrollView, StyleSheet, type ScrollViewProps } from 'react-native';
import { readableColumn } from '@/components/ui/readableColumn';

type Props = ScrollViewProps & {
  children: React.ReactNode;
};

export function SettingsScreen({ children, contentContainerStyle, ...rest }: Props) {
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="bg-systemBackground"
      contentContainerStyle={[readableColumn, styles.content, contentContainerStyle]}
      {...rest}
    >
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: 40,
    paddingTop: 8,
  },
});
