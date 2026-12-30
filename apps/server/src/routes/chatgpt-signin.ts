// Signing in with ChatGPT from an account's card in Settings → Funding (BOS-4885), owner only. The work is in services/chatgpt-signin.ts.
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { CHATGPT_CALLBACK_MAX, CHATGPT_ERRORS } from "@boss-man/shared";
import type { ChatgptRefusal, chatgptSigninService } from "../services/chatgpt-signin.js";

const Params = z.object({ id: z.string().uuid() });
const OneCompany = z.object({ companyId: z.string().uuid() });
const Start = OneCompany.extend({ unattendedConsent: z.boolean().optional(), freshAccount: z.boolean().optional() });
const Finish = OneCompany.extend({ address: z.string().trim().min(1).max(CHATGPT_CALLBACK_MAX) });

export function chatgptSigninRoutes(owner: FastifyInstance, chatgpt: ReturnType<typeof chatgptSigninService>) {
  const answer = <T extends object>(reply: FastifyReply, out: T | ChatgptRefusal) =>
    "error" in out ? reply.code(out.status).send({ error: "chatgpt_signin", message: out.error }) : out;

  owner.get("/api/funding-sources/:id/chatgpt", async (req, reply) => {
    const runners = await chatgpt.list(Params.parse(req.params).id);
    return runners ? { runners } : reply.code(404).send({ error: "not_found" });
  });

  owner.post("/api/funding-sources/:id/chatgpt/signin", async (req, reply) => {
    const b = Start.parse(req.body);
    // The page's tick box, asked for again here: without the owner's yes no sign-in begins and no login is ever made.
    if (b.unattendedConsent !== true) return reply.code(400).send({ error: "chatgpt_signin", message: "Say first that agents may use your ChatGPT plan when you're not here: tick the box, then press Continue with ChatGPT." });
    return answer(reply, await chatgpt.start(Params.parse(req.params).id, b));
  });

  owner.post("/api/funding-sources/:id/chatgpt/callback", async (req, reply) => {
    const { id } = Params.parse(req.params);
    // A schema error would repeat the pasted address, which holds a one-time code.
    const b = Finish.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "chatgpt_signin", message: CHATGPT_ERRORS.not_the_address });
    return answer(reply, await chatgpt.finish(id, b.data));
  });

  owner.post("/api/funding-sources/:id/chatgpt/signout", async (req, reply) => answer(reply, await chatgpt.disconnect(Params.parse(req.params).id, OneCompany.parse(req.body).companyId)));

  owner.post("/api/funding-sources/:id/chatgpt/check", async (req, reply) => answer(reply, await chatgpt.check(Params.parse(req.params).id, OneCompany.parse(req.body).companyId)));
}
