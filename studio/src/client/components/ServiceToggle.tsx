import type { ReactNode } from 'react';

export function ServiceToggle({ title, enabled, onChange, children, actions, showActions }: {
  title: string; enabled: boolean; onChange(enabled: boolean): void; children: ReactNode; actions?: ReactNode; showActions?: boolean;
}) {
  return <section className="paper-section form-stack">
    <h2 className="service-head"><label className="check"><input type="checkbox" checked={enabled} onChange={event => onChange(event.target.checked)} />{title}</label></h2>
    {enabled && children}
    {(showActions ?? enabled) && actions}
  </section>;
}
