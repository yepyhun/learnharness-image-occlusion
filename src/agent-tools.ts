import type { PluginBackendContext, PluginTools } from "learnharness-plugin-api";
import type { OcclusionProposal, ProposalToolDetails } from "./types.ts";

export const PROPOSE_TOOL_NAME = "propose_image_occlusion";

export const PROPOSE_TOOL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    source: {
      type: "string",
      enum: ["latest_chat_image", "snapshot"],
      description:
        "Honnan vegye a képet: 'latest_chat_image' (a beszélgetés legfrissebb képe, alapértelmezett) vagy 'snapshot' (konkrét snapshotId alapján).",
    },
    snapshotId: {
      type: "string",
      pattern: "^[a-f0-9]{64}$",
      description: "Kötelező ha source='snapshot': a show_image vagy visual által visszaadott 64 karakteres SHA-256 snapshotId.",
    },
    focus: {
      type: "string",
      maxLength: 500,
      description: "Opcionális fókusz-utasítás, hogy pontosan mely feliratokat vagy elemeket takarja ki az AI (pl. csak a fő összetevők).",
    },
    deckName: {
      type: "string",
      maxLength: 120,
      description: "Opcionális javasolt paklinév a mentéshez.",
    },
    title: {
      type: "string",
      maxLength: 200,
      description: "Opcionális cím a kártyajavaslathoz.",
    },
    mode: {
      type: "string",
      enum: ["hide-all-guess-one", "hide-one-guess-one"],
      description: "Kitakarási mód: 'hide-all-guess-one' (alapértelmezett) vagy 'hide-one-guess-one'.",
    },
  },
} as const;

export const OCCLUSION_AGENT_INSTRUCTIONS = [
  "Képkitakarásos tanulókártya-javaslat (propose_image_occlusion):",
  "- Csak akkor hívd a propose_image_occlusion eszközt, ha a tanuló kifejezetten képkitakarós kártyát kér, vagy egy feliratos ábra aktív begyakorlását segíti; ne generálj felesleges kártyákat minden képhez.",
  "- Chatbe beillesztett vagy már megjelenített ábrához hívd: propose_image_occlusion({ source: 'latest_chat_image' }).",
  "- Lokális képfájl esetén tanár módban ELŐBB a host show_image eszközével jelenítsd meg a képet (amely betartja a fájlhozzáférési szabályokat), és UTÁNA hívd a propose_image_occlusion eszközt; gyakorlás módban pedig kérd meg a tanulót, hogy illessze be a képet közvetlenül a chatbe.",
  "- A sikeres hívás interaktív előnézeti kártyát jelenít meg a chatben, ahol a tanuló egy kattintással mentheti pakliba vagy finomíthatja a stúdióban.",
].join("\n");

export interface ProposalCreatorService {
  createProposalFromChat(
    chatId: string,
    rawInput: unknown,
    signal?: AbortSignal,
  ): Promise<{ proposal: OcclusionProposal; details: ProposalToolDetails }>;
}

type PluginToolList = ReturnType<PluginTools["create"]>;

export function registerOcclusionAgentContributions(
  ctx: PluginBackendContext,
  service: ProposalCreatorService,
): () => void {
  const unregisterInstructions = ctx.registerInstructions({
    agents: ["teacher", "practice"],
    text: OCCLUSION_AGENT_INSTRUCTIONS,
  });

  const unregisterTools = ctx.registerTools({
    agents: ["teacher", "practice"],
    create(turnContext): PluginToolList {
      const tool: PluginToolList[number] = {
        name: PROPOSE_TOOL_NAME,
        label: "Képkitakarás javaslat",
        description:
          "AI Vision segítségével automatikusan felismeri egy chatbeli ábra/kép feliratait és interaktív képkitakarásos (Image Occlusion) tanulókártya-javaslatot készít.",
        parameters: PROPOSE_TOOL_SCHEMA as unknown as PluginToolList[number]["parameters"],
        async execute(_toolCallId: string, input: unknown, signal?: AbortSignal) {
          const { proposal, details } = await service.createProposalFromChat(
            turnContext.chatId,
            input,
            signal,
          );
          const modeLabel =
            proposal.mode === "hide-all-guess-one"
              ? "Mindet takar, egyet kérdez"
              : "Egyet takar, egyet kérdez";
          const summary = [
            `Elkészült a képkitakarásos kártyajavaslat: „${proposal.title}”.`,
            `Felismert maszkok: ${proposal.masks.length} db · Mód: ${modeLabel} · Modell: ${proposal.modelUsed}.`,
            "A fenti interaktív kártyán egy kattintással elmentheted pakliba, vagy megnyithatod a stúdióban finomhangolásra.",
          ].join(" ");
          return {
            content: [{ type: "text", text: summary }],
            details,
          };
        },
      };
      return [tool];
    },
  });

  return () => {
    unregisterTools();
    unregisterInstructions();
  };
}
