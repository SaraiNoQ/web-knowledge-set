import { createRemoteJWKSet, jwtVerify } from "jose";
import { CloudHttpError } from "./extension";

export interface CollaborationEnv {
  COLLABORATION_DEV?: string;
  COLLABORATION_ACCESS_ISSUER?: string;
  COLLABORATION_ACCESS_AUDIENCE?: string;
}
const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
export function collaborationConfigured(env: CollaborationEnv) {
  return env.COLLABORATION_DEV === "true" &&
    typeof env.COLLABORATION_ACCESS_ISSUER === "string" &&
    /^https:\/\/[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/u.test(env.COLLABORATION_ACCESS_ISSUER) &&
    typeof env.COLLABORATION_ACCESS_AUDIENCE === "string" &&
    /^[0-9a-f]{64}$/u.test(env.COLLABORATION_ACCESS_AUDIENCE);
}
export async function collaborationActor(request: Request, env: CollaborationEnv): Promise<string> {
  if (!collaborationConfigured(env)) throw new CloudHttpError(404, "COLLAB_DISABLED", "Collaboration is disabled");
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || token.length > 16384) throw new CloudHttpError(401, "COLLAB_UNAUTHORIZED", "Authenticated Access user required");
  const issuer = env.COLLABORATION_ACCESS_ISSUER!;
  // Static Assets routing does not propagate ctx.access. Verify signed identity
  // using only deployment-configured issuer and audience; never trust headers
  // containing an email or dynamically fetch JWT-supplied URLs.
  let resolver = jwks.get(issuer);
  if (!resolver) {
    resolver = createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs"));
    jwks.set(issuer, resolver);
  }
  try {
    const { payload } = await jwtVerify(token, resolver, {
      issuer, audience: env.COLLABORATION_ACCESS_AUDIENCE!, algorithms: ["RS256"],
      requiredClaims: ["exp", "sub", "email"], clockTolerance: 5,
    });
    if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 256 ||
      typeof payload.email !== "string" || !payload.email || payload.email.length > 320) throw new Error("User identity required");
    // Never return or store raw email or subject; pseudonymous session labels
    // identify cursors, and the actor hash binds privileges to a verified user.
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(issuer + "\n" + payload.sub));
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { throw new CloudHttpError(401, "COLLAB_UNAUTHORIZED", "Invalid Access identity"); }
}
