'use client';
import dynamic from '../dynamic';
import { closeUsage, useUsageTarget } from './usageModalStore';

const UsageModal = dynamic(() => import('./UsageModal'), { ssr: false });

/** THE Usage modal of a page (§14.141), opened through `openUsage`. */
export default function UsageModalHost({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const target = useUsageTarget();
  if (!target) return null;
  return <UsageModal target={target} onClose={closeUsage} onOpenSession={onOpenSession} />;
}
