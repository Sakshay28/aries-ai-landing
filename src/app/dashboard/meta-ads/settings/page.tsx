import { Metadata } from 'next';
import { MetaAdsSettingsClient } from '../_components/MetaAdsSettingsClient';

export const metadata: Metadata = {
  title: 'Meta Ads — Connection | Fourvia Chat',
  description: 'Connect your Meta Ads account to Fourvia Chat.',
};

export default function MetaAdsSettingsPage() {
  return <MetaAdsSettingsClient />;
}
