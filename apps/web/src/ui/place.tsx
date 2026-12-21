import type { Session } from '@decoyline/contracts';
import { createContext, use } from 'react';
import type { ComponentProps } from 'react';
import { Link } from 'react-router';

export type Role = Session['sources'][number]['role'];

/** Who is here, and which database they look at. */
export interface Place {
  session: Session;
  source: Session['sources'][number];
  /** A reviewer decides; an admin can do that too. */
  reviewer: boolean;
  admin: boolean;
}

export const PlaceContext = createContext<Place | null>(null);

export function usePlace(): Place {
  const place = use(PlaceContext);
  if (!place) throw new Error('this screen needs a source');
  return place;
}

/** The address of a place, for the same database. */
export function to(path: string, sourceId: string, more: Record<string, string> = {}): string {
  return `${path}?${new URLSearchParams({ ...more, source: sourceId }).toString()}`;
}

/** A link that stays with the database on the screen. */
export function Go({
  path,
  more,
  ...rest
}: Omit<ComponentProps<typeof Link>, 'to'> & { path: string; more?: Record<string, string> }) {
  const { source } = usePlace();
  return <Link to={to(path, source.id, more)} {...rest} />;
}
