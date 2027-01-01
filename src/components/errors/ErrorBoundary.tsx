import React from 'react';
import { writeLog } from '../../lib/logger';

export interface CrashInfo {
  /** Part of the UI that crashed, used in the copied details. */
  area: string;
  error: unknown;
  componentStack: string | null;
  /** Renders the children again. */
  reset: () => void;
}

interface ErrorBoundaryProps {
  area: string;
  fallback: (crash: CrashInfo) => React.ReactNode;
  /** The children are rendered again when this value changes, e.g. after a folder change. */
  resetKey?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  /** Boxed: any value can be thrown, including null. */
  crash: { error: unknown } | null;
  componentStack: string | null;
}

/** Contains rendering errors of its children. React already prints them to the console. */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { crash: null, componentStack: null };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { crash: { error } };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    writeLog('error', `Interface crash in ${this.props.area}:`, error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps, prevState: ErrorBoundaryState): void {
    // `prevState.crash`: when the new key itself caused the crash, retrying at once is pointless.
    if (this.state.crash && prevState.crash && prevProps.resetKey !== this.props.resetKey) {
      this.reset();
    }
  }

  reset = (): void => this.setState({ crash: null, componentStack: null });

  render(): React.ReactNode {
    const { crash, componentStack } = this.state;
    if (!crash) return this.props.children;
    return this.props.fallback({
      area: this.props.area,
      error: crash.error,
      componentStack,
      reset: this.reset,
    });
  }
}
