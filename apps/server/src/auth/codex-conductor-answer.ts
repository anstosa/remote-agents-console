import { isDeepStrictEqual } from 'node:util';
import type { ControlService } from './control.js';
import type { AuthService, Session } from './service.js';

declare const browserAnswer: unique symbol;
declare const browserAuthority: unique symbol;
export type CodexConductorBrowserAnswer = Readonly<{ [browserAnswer]: true }>;
export type CodexConductorBrowserAuthority = Readonly<{ [browserAuthority]: true }>;
export type CodexConductorBrowserRoute = Readonly<{ agentId: string; questionId: string; answers: Readonly<Record<string, string>> }>;
type BrowserProof = Readonly<{ host: string | undefined; origin: string | undefined; cookie: string | undefined; csrf: string | undefined }>;
export type CodexConductorBrowserIssuer = Readonly<{
  authority: CodexConductorBrowserAuthority;
  authorize(controlled: Session, proof: BrowserProof, route: CodexConductorBrowserRoute): CodexConductorBrowserAnswer | undefined;
}>;
type Pending = {
  readonly authority: CodexConductorBrowserAuthority;
  readonly control: ControlService;
  readonly sessionId: string;
  readonly generation: string;
  readonly authenticated: () => boolean;
  readonly route: CodexConductorBrowserRoute;
  binding?: Readonly<{ placeId: string; projectId: string; current: () => boolean }>;
};

const pending = new WeakMap<CodexConductorBrowserAnswer, Pending>();
const configured = new WeakMap<CodexConductorBrowserIssuer, Readonly<{ auth: AuthService; control: ControlService; host: string; origin: string }>>();

// require an injected issuer to belong to the real app lifetime and exact browser origin
export function matchesCodexConductorBrowserIssuer(issuer: CodexConductorBrowserIssuer, auth: AuthService, control: ControlService, expected: URL): boolean {
  const config = configured.get(issuer);
  return config?.auth === auth && config.control === control && config.host === expected.host && config.origin === expected.origin;
}

// issue only from the authenticated controlled browser's native answer route
export function createCodexConductorBrowserAuthority(auth: AuthService, control: ControlService, expected: URL): CodexConductorBrowserIssuer {
  const authority = Object.freeze(Object.create(null)) as CodexConductorBrowserAuthority;
  const { host: expectedHost, origin: expectedOrigin } = expected;
  // only the app retains the issuer; the journal receives just this authority's identity
  const authorize = (controlled: Session, proof: BrowserProof, route: CodexConductorBrowserRoute): CodexConductorBrowserAnswer | undefined => {
    const { host, origin, cookie, csrf } = proof;
    const { id: sessionId, csrf: sessionCsrf } = controlled;
    // check the real signed browser session, not a caller's identity assertion
    const authenticated = (): boolean => {
      const session = auth.get(auth.unsign(cookie));
      return session !== undefined && session.id === sessionId && session.csrf === sessionCsrf && auth.csrf(session, csrf);
    };
    const generation = control.reservationGeneration(sessionId);
    // the browser guards and ownership generation must agree before minting
    if (host !== expectedHost || origin !== expectedOrigin || generation === undefined || !authenticated()) return undefined;
    const capability = Object.freeze(Object.create(null)) as CodexConductorBrowserAnswer;
    pending.set(capability, { authority, control, sessionId, generation, authenticated,
      route: Object.freeze({ agentId: route.agentId, questionId: route.questionId, answers: Object.freeze({ ...route.answers }) }) });
    return capability;
  };
  const issuer = Object.freeze({ authority, authorize });
  configured.set(issuer, { auth, control, host: expectedHost, origin: expectedOrigin });
  return issuer;
}

// pin the exact structured connection and displayed question once before invoking the role client
export function bindCodexConductorBrowserAnswer(capability: CodexConductorBrowserAnswer | undefined,
  route: CodexConductorBrowserRoute, placeId: string, projectId: string, current: () => boolean): capability is CodexConductorBrowserAnswer {
  const decision = capability === undefined ? undefined : pending.get(capability);
  // a changed displayed answer or detached connection cannot inherit the browser's decision
  if (decision === undefined || decision.binding !== undefined || !isDeepStrictEqual(decision.route, route)
    || !decision.authenticated() || decision.control.reservationGeneration(decision.sessionId) !== decision.generation || !current()) return false;
  decision.binding = Object.freeze({ placeId, projectId, current });
  return true;
}

// consume only a real browser capability and serialize final acceptance against the actual console reservation
export async function settleCodexConductorBrowserAnswer(authority: CodexConductorBrowserAuthority, capability: CodexConductorBrowserAnswer,
  route: CodexConductorBrowserRoute & { placeId: string; projectId: string },
  accept: (reservation: Readonly<{ sessionId: string; generation: string }>, current: () => boolean) => boolean): Promise<boolean> {
  const decision = pending.get(capability);
  // no serialized, forged or unbound capability can cross the commit boundary
  if (decision === undefined || decision.authority !== authority) return false;
  pending.delete(capability);
  const { binding, sessionId, generation } = decision;
  // never transfer an explicit browser decision to another answer or place
  if (binding === undefined || binding.placeId !== route.placeId || binding.projectId !== route.projectId
    || !isDeepStrictEqual(decision.route, { agentId: route.agentId, questionId: route.questionId, answers: route.answers })) return false;
  return await decision.control.answerSettlement(sessionId, generation, () => {
    // recheck both browser authority and the exact display after entering the ownership queue
    const current = (): boolean => decision.authenticated() && decision.control.reservationGeneration(sessionId) === generation && binding.current();
    return current() && accept(Object.freeze({ sessionId, generation }), current);
  });
}
