declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ButtonHTMLAttributes, ForwardRefExoticComponent, InputHTMLAttributes, ReactNode, ReactPortal, RefAttributes } from 'react';
  export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar';
  export type TagTone = 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger';
  export const Button: ForwardRefExoticComponent<{
    variant?: ButtonVariant;
    size?: 'md' | 'sm';
    icon?: ReactNode;
    className?: string;
    children?: ReactNode;
  } & ButtonHTMLAttributes<HTMLButtonElement> & RefAttributes<HTMLButtonElement>>;
  export const Input: ForwardRefExoticComponent<{
    icon?: ReactNode;
    className?: string;
  } & InputHTMLAttributes<HTMLInputElement> & RefAttributes<HTMLInputElement>>;
  export function Tag(props: { tone?: TagTone; className?: string; children?: ReactNode }): JSX.Element;
  export function Modal(props: {
    open: boolean;
    onClose: () => void;
    title: string;
    closeLabel: string;
    description?: string;
    children?: ReactNode;
    footer?: ReactNode;
  }): ReactPortal | null;
}
declare module '*.svg' {
  const svg: string;
  export default svg;
}
