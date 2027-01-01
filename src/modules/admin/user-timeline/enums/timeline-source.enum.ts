/**
 * Datastore from which a timeline entry originated.
 */
export enum TimelineSource {
  POSTGRES = 'POSTGRES',
  SUPABASE = 'SUPABASE',
  BIGQUERY = 'BIGQUERY',
}
