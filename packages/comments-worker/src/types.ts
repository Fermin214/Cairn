export type Provider = 'google' | 'github' | 'steam';
export interface PublicConfig {
  allowGuest: boolean;
  moderateGuest: boolean;
  providers: Provider[];
  turnstileSiteKey?: string;
}
export interface RuntimeConfig extends PublicConfig {
  siteName: string;
  siteUrl: string;
  ownerEmail?: string;
  ownerBind?: string;
  resendFrom?: string;
}
export interface Viewer {
  id: string;
  name: string;
  avatar?: string;
  isOwner: boolean;
  notifyEmail?: string;
}
export interface Comment {
  id: string;
  name: string;
  avatar?: string;
  isOwner: boolean;
  body: string;
  createdAt: number;
  parentId?: string;
  replyToName?: string;
  canDelete: boolean;
}
export interface CommentPage {
  config: PublicConfig;
  viewer: Viewer | null;
  comments: Comment[];
  total: number;
  nextCursor: string | null;
}
