import '@/lib/i18n';

import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { OpenPortsSection } from './OpenPortsSection';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

it('offers an SSH console on port 22 and on another port that answers as SSH, and on no other', () => {
  render(
    <OpenPortsSection
      openPorts={[{ port: 22, service: '' }, { port: 2222, service: 'ssh' }, { port: 23, service: 'telnet' }, { port: 80, service: 'http' }]}
      assetId="a1" assetIp="10.0.0.5" suggestedBridgeDeviceId={null} devices={[]} devicesError={false}
      onRetryDevices={() => {}} onAnnounce={() => {}} expanded={false} onToggle={() => {}}
    />,
  );
  expect(screen.getByTestId('network-detail-port-ssh-22')).toHaveAttribute('href', '/remote/ssh/a1?port=22');
  expect(screen.getByTestId('network-detail-port-ssh-2222')).toHaveAttribute('href', '/remote/ssh/a1?port=2222');
  expect(screen.getAllByText('Open SSH')).toHaveLength(2);
});
