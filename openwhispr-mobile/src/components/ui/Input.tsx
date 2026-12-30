import React from 'react';
import { TextInput, TextInputProps, View, type TextInputInstance } from 'react-native';
import { Text } from '@/components/ui/Text';
import { AppFont } from '@/lib/fonts';
import { useThemePalette } from '@/hooks/useThemePalette';
import { cn } from '../../lib/utils';

export interface InputProps extends TextInputProps {
  label?: string;
  error?: string;
  containerClassName?: string;
}

export const Input = React.forwardRef<TextInputInstance, InputProps>(
  ({ className, label, error, containerClassName, style, placeholderTextColor, ...props }, ref) => {
    const { palette } = useThemePalette();
    return (
      <View className={cn('flex flex-col space-y-2', containerClassName)}>
        {label && <Text className="text-sm font-medium leading-none text-label">{label}</Text>}
        <TextInput
          ref={ref}
          className={cn(
            'h-12 rounded-[12px] border border-border-default bg-surface-primary px-4 py-3 text-base text-label',
            error && 'border-red-solid',
            className,
          )}
          placeholderTextColor={placeholderTextColor ?? palette.textTertiary}
          style={[{ fontFamily: AppFont.regular, borderCurve: 'continuous' }, style]}
          {...props}
        />
        {error && <Text className="text-sm text-red-text">{error}</Text>}
      </View>
    );
  },
);

Input.displayName = 'Input';
