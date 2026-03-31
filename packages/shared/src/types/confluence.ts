export interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
  type: "global" | "personal";
  status: "current" | "archived";
  _links: { webui: string };
}

export interface ConfluencePage {
  id: string;
  title: string;
  status: "current" | "archived";
  parentId?: string;
  version: {
    number: number;
    createdAt: string;
    authorId?: string;
  };
  body?: {
    storage?: { value: string };
  };
  _links: { webui: string };
}

export interface ConfluencePageVersion {
  number: number;
  createdAt: string;
  authorId?: string;
  message?: string;
}

export interface AtlassianResource {
  id: string;
  url: string;
  name: string;
  scopes: string[];
  avatarUrl?: string;
}

export interface AtlassianTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
}
