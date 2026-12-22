import React from 'react';
import { View, ViewProps, type TextProps } from 'react-native';
import { Text } from '@/components/ui/Text';
import { cn } from '../../lib/utils';

export interface CardProps extends ViewProps {
  children: React.ReactNode;
}

export function Card({ className, children, style, ...props }: CardProps) {
  return (
    <View
      className={cn(
        'rounded-[16px] border border-border-default bg-surface-primary p-4',
        className,
      )}
      style={[{ borderCurve: 'continuous' }, style]}
      {...props}
    >
      {children}
    </View>
  );
}

export function CardHeader({ className, children, ...props }: CardProps) {
  return (
    <View className={cn('flex flex-col space-y-1.5 pb-3', className)} {...props}>
      {children}
    </View>
  );
}

export function CardTitle({ className, children, ...props }: TextProps & { className?: string }) {
  return (
    <Text
      accessibilityRole="header"
      className={cn('text-xl font-semibold leading-none tracking-tight text-label', className)}
      {...props}
    >
      {children}
    </Text>
  );
}

export function CardDescription({
  className,
  children,
  ...props
}: TextProps & { className?: string }) {
  return (
    <Text className={cn('text-sm text-secondaryLabel', className)} {...props}>
      {children}
    </Text>
  );
}

export function CardContent({ className, children, ...props }: CardProps) {
  return (
    <View className={cn('pt-0', className)} {...props}>
      {children}
    </View>
  );
}

export function CardFooter({ className, children, ...props }: CardProps) {
  return (
    <View className={cn('flex flex-row items-center pt-3', className)} {...props}>
      {children}
    </View>
  );
}
