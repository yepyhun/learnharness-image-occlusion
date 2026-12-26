/**
 * Self-contained ambient type declarations for LearnHarness Plugin API v1.
 *
 * Strictly mirrors the exported public surface of LearnHarness's generated
 * plugin SDK (`scripts/build-plugin-types.mjs`), with zero external runtime
 * or peer dependencies (`@earendil-works/*`, `typebox` are structurally inlined
 * as non-exported internal helper types inside this ambient module).
 *
 * Drift against the live LearnHarness host SDK is verified continuously by
 * `own-plugins/scripts/verify-all.mjs`.
 */
declare module "learnharness-plugin-api" {
	// ─── Internal structural helpers (NOT exported — matches live host SDK) ───

	type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";
	type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

	interface TextContent {
		type: "text";
		text: string;
		textSignature?: string;
	}

	interface ImageContent {
		type: "image";
		data: string;
		mimeType: string;
	}

	interface ThinkingContent {
		type: "thinking";
		thinking: string;
		thinkingSignature?: string;
		redacted?: boolean;
	}

	interface ToolCall {
		type: "toolCall";
		id: string;
		name: string;
		arguments: Record<string, any>;
		thoughtSignature?: string;
	}

	interface Usage {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
		cost: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			total: number;
		};
	}

	interface UserMessage {
		role: "user";
		content: string | (TextContent | ImageContent)[];
		timestamp: number;
	}

	interface AssistantMessage {
		role: "assistant";
		content: (TextContent | ThinkingContent | ToolCall)[];
		api: string;
		provider: string;
		model: string;
		responseModel?: string;
		responseId?: string;
		providerThinkingLevel?: string;
		thinkingLevel?: string;
		usage: Usage;
		stopReason: StopReason;
		errorMessage?: string;
		rawStopReason?: string;
		endTurn?: boolean;
		timestamp: number;
		durationMs?: number;
	}

	type ToolResultMessage<TDetails = any> = {
		role: "toolResult";
		toolCallId: string;
		toolName: string;
		content: (TextContent | ImageContent)[];
		details?: TDetails;
		usage?: Usage;
		isError: boolean;
		timestamp: number;
		durationMs?: number;
	};

	interface LhMarkerMessage {
		id: string;
		role: "custom";
		customType:
			| "graph-context"
			| "probe-handoff"
			| "probe-skipped"
			| "subagent-steer"
			| "subagent-abort"
			| "plan-block"
			| "practice-thinking"
			| "plugin-problem-submission"
			| "practice-next"
			| "problem-dismissed"
			| "compaction"
			| "side-question"
			| "side-question-told";
		content: string;
		display: boolean;
		details: unknown;
		timestamp: number;
	}

	type Message = UserMessage | AssistantMessage | ToolResultMessage;

	type LhMessage = (UserMessage | AssistantMessage | ToolResultMessage | LhMarkerMessage) & {
		id: string;
		cliContextWindow?: number;
		cliContextUsed?: number;
		lhQuestions?: Record<string, unknown>;
	};

	interface Context {
		systemPrompt?: string;
		messages: Message[];
		tools?: Array<{
			name: string;
			description: string;
			parameters: Record<string, unknown>;
		}>;
	}

	interface AssistantMessageEvent {
		type: string;
		partial?: AssistantMessage;
		message?: AssistantMessage;
		error?: AssistantMessage;
		delta?: string;
		reason?: string;
		[key: string]: unknown;
	}

	interface AgentToolResult<T = any> {
		content: (TextContent | ImageContent)[];
		details: T;
		structuredContent?: JsonValue;
		usage?: Usage;
		isError?: boolean;
		terminate?: boolean;
	}

	type AgentToolUpdateCallback<T = any> = (partialResult: AgentToolResult<T>) => void;

	interface AgentTool<TParameters extends object = any, TDetails = any> {
		name: string;
		label: string;
		description: string;
		parameters: TParameters;
		prepareArguments?: (args: unknown) => any;
		outputSchema?: object;
		execute: (
			toolCallId: string,
			params: any,
			signal?: AbortSignal,
			onUpdate?: AgentToolUpdateCallback<TDetails>,
		) => Promise<AgentToolResult<TDetails>>;
		replay?: "never" | "safe";
		executionMode?: "sequential" | "parallel";
	}

	interface ServerEvents {
		"turn-started": { chatId: string };
		"turn-settled": { chatId: string };
		"jobs-changed": { chatId?: string };
		"activity-changed": Record<string, never>;
		"chats-changed": Record<string, never>;
		"sources-changed": Record<string, never>;
		"subscriptions-changed": Record<string, never>;
		"record-changed": { chatId: string };
		"compaction-changed": { chatId: string; running: boolean };
		"side-chats-changed": { chatId: string };
		"plugins-changed": { communityEnabled?: boolean };
		"plugin-message": { pluginId: string; topic: string; data?: unknown };
	}

	type ServerEventType = keyof ServerEvents;
	type ServerEvent<K extends ServerEventType = ServerEventType> = {
		[T in K]: { type: T } & ServerEvents[T];
	}[K];

	type Phase3 = "probe" | "plan" | "teach";
	type PlanNodeStatus = "planned" | "active" | "completed" | "skipped";

	interface PlanNode {
		id: string;
		title: string;
		summary?: string;
		status?: PlanNodeStatus;
	}

	interface PlanEdge {
		from: string;
		to: string;
	}

	interface PlanTree {
		nodes: PlanNode[];
		edges: PlanEdge[];
		version?: number;
	}

	interface SideChatAnchor {
		messageId: string;
		partId: string;
		blockIndex: number;
		blockText: string;
	}

	interface SideChatMessage {
		id: string;
		role: "user" | "assistant";
		text: string;
		quotes?: string[];
		quoteCitations?: string[];
		at: string;
		model?: string;
		requestId?: string;
		stopped?: boolean;
		pending?: boolean;
		error?: string;
	}

	interface SideChatThread {
		id: string;
		anchor: SideChatAnchor;
		open: boolean;
		createdAt: string;
		messages: SideChatMessage[];
		contextSnapshot?: SideChatMessage[];
	}

	interface ChatSettings {
		model?: { provider: string; id: string };
		thinkingLevel?: ThinkingLevel;
	}

	interface ImageSnapshot {
		mimeType: "image/png" | "image/jpeg";
		data: string;
		width: number;
		height: number;
	}

	interface ProvenancePoint {
		chatId: string;
		messageId: string;
	}

	interface GraphEdge {
		from: string;
		to: string;
	}

	interface Cluster {
		id: string;
		label: string | null;
		members: string[];
	}

	interface ModelCatalogEntry {
		id: string;
		name: string;
		provider: string;
		reasoning: boolean;
		input: ("text" | "image")[];
		supportedLevels: ThinkingLevel[];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
		contextWindow: number | null;
		defaultContextWindow?: number;
		maxContextWindow?: number;
		contextWindowSource?: "account";
		contextWindowKey?: string;
		maxTokens: number | null;
	}

	interface CatalogDefaults {
		model: { provider: string; id: string };
		thinkingLevel?: ThinkingLevel;
	}

	interface CatalogProvider {
		id: string;
		envVar: string;
		keyPresent: boolean;
	}

	type BackgroundModelRole =
		| "researcher"
		| "demoBuilder"
		| "visualMaker"
		| "extractor"
		| "auditor"
		| "sideQuestion";

	type ModelSlotName = "strong" | "cheap" | "vision";

	interface ModelSlot {
		model: { provider: string; id: string };
		thinkingLevel?: ThinkingLevel;
		cacheRetention?: "none" | "short" | "long";
	}

	type RolePins = Record<
		BackgroundModelRole,
		{ model: { provider: string; id: string }; thinkingLevel?: ThinkingLevel } | null
	>;

	type SlotPins = Record<ModelSlotName, ModelSlot | null>;

	type TSchema = Record<string, unknown>;

	// ─── Public exports (1:1 with LearnHarness `dist/plugin-sdk/index.d.ts`) ──

	export type ChatKind = "teach" | "practice";

	export interface ChatRecord {
		id: string;
		title: string;
		createdAt: string;
		updatedAt: string;
		messages: LhMessage[];
		imageSnapshots?: Record<string, ImageSnapshot>;
		kind?: ChatKind;
		tree?: PlanTree;
		turns?: unknown[];
		extractions?: unknown[];
		settings?: ChatSettings;
		sideChats?: SideChatThread[];
		version?: number;
	}

	export interface ChatListItem {
		id: string;
		title: string;
		createdAt: string;
		updatedAt: string;
		kind: ChatKind;
		messageCount: number;
		phase: Phase3;
		pendingQuestion: boolean;
		pendingProblem: boolean;
		settings?: ChatSettings;
		busy: boolean;
		compacting: boolean;
	}

	export interface ModelCatalogResponse {
		models: ModelCatalogEntry[];
		defaults: CatalogDefaults | null;
		rolePins: RolePins;
		slots: SlotPins;
		providers: CatalogProvider[];
	}

	export interface GraphNode {
		id: string;
		name: string;
		statement: string;
		aliases: string[];
		createdAt: string;
		provenance: ProvenancePoint[];
	}

	export interface GraphChain {
		id: string;
		premises: string[];
		conclusion: string;
		provenance: ProvenancePoint[];
		createdAt: string;
	}

	export interface SessionCheckpoint {
		chatId: string;
		foldedAt: string;
	}

	export interface CoverageEntry {
		chatId: string;
		fp: string;
		tokens: number;
		foldedAt: string;
	}

	export interface NotesSource {
		id: string;
		filePath: string;
		importedAt: string;
		contentFp?: string;
		extractions?: unknown[];
	}

	export interface Position {
		x: number;
		y: number;
	}

	export interface GraphSnapshot {
		nodes: GraphNode[];
		propositions: GraphNode[];
		edges: GraphEdge[];
		logicalEdges: GraphEdge[];
		impLinks: Array<{ id: string; premises: string[]; conclusion: string }>;
		chains: GraphChain[];
		sessions: Record<string, string>;
		fileSources: Record<string, string>;
		nodeSessions: Record<string, string[]>;
		clusters: Cluster[];
		positions?: Record<string, Position>;
	}

	export type PluginCleanup = () => void | Promise<void>;

	export interface PluginManifest {
		apiVersion: 1;
		id: string;
		name: string;
		version: string;
		minAppVersion: string;
		description?: string;
		author?: string;
		icon?: string;
		main?: string;
		backend?: string;
		styles?: string;
	}

	export interface PluginInfo {
		id: string;
		origin: "core" | "community";
		manifest?: PluginManifest;
		repository?: string;
		restartRequired?: boolean;
		enabled: boolean;
		status: "disabled" | "active" | "error";
		error?: string;
		revision: string;
	}

	export interface PluginNotification {
		pluginId: string;
		topic: string;
		data?: unknown;
	}

	export interface PluginPdfInfo {
		pageCount: number;
		title?: string;
		maxRenderPixels: number;
		maxBytes: number;
	}

	export interface PluginPdfRenderOptions {
		page: number;
		scale?: number;
		signal?: AbortSignal;
	}

	export interface PluginPdfRenderResult {
		page: number;
		pageCount: number;
		width: number;
		height: number;
		mimeType: "image/png";
		dataBase64: string;
	}

	export interface PluginGraphFileData {
		"nodes.jsonl": GraphNode[];
		"chains.jsonl": GraphChain[];
		"sessions.jsonl": SessionCheckpoint[];
		"coverage.jsonl": CoverageEntry[];
		"sources.json": NotesSource[];
		"positions.json": Record<string, Position>;
		"render-settings.json": unknown;
		"format.json": unknown;
	}

	export interface PluginLearningData {
		readonly directory: string;
		listSessions(): ChatListItem[];
		getSession(id: string): ChatRecord | null;
		graph(): GraphSnapshot;
		readGraphFile<K extends keyof PluginGraphFileData>(name: K): PluginGraphFileData[K];
	}

	export type PluginModelSpec = NonNullable<ChatSettings["model"]> & {
		thinkingLevel?: ChatSettings["thinkingLevel"];
	};

	export type PluginCallPurpose = "user" | "background";

	export interface PluginInferenceOptions {
		temperature?: number;
		maxTokens?: number;
		cacheRetention?: "none" | "short" | "long";
		reasoning?: Exclude<ThinkingLevel, "off">;
		thinkingBudgets?: Partial<Record<"minimal" | "low" | "medium" | "high", number>>;
		toolChoice?: "auto" | "none";
		timeoutMs?: number;
		maxRetries?: number;
		maxRetryDelayMs?: number;
		metadata?: Record<string, unknown>;
	}

	export interface PluginInferenceRequest {
		model: PluginModelSpec;
		context: Context;
		purpose: PluginCallPurpose;
		options?: PluginInferenceOptions;
		signal?: AbortSignal;
	}

	export interface PluginInference {
		catalog(): Promise<ModelCatalogResponse>;
		stream(request: PluginInferenceRequest): AsyncIterable<AssistantMessageEvent>;
		complete(request: PluginInferenceRequest): Promise<AssistantMessage>;
		managedComplete?(request: PluginInferenceRequest): Promise<AssistantMessage>;
	}

	export type PluginAgentKind = "prober" | "teacher" | "practice";

	export interface PluginInstructions {
		agents: PluginAgentKind[];
		text: string;
	}

	export interface PluginToolContext {
		readonly chatId: string;
		readonly agent: PluginAgentKind;
	}

	export interface PluginTools {
		agents: PluginAgentKind[];
		create(context: PluginToolContext): AgentTool<any>[];
	}

	export interface PluginBackgroundMeta {
		taskId: string;
		status: "succeeded" | "failed" | "cancelled" | "interrupted";
	}

	export interface PluginBackgroundTool<T extends TSchema = TSchema> {
		name: string;
		label: string;
		description: string;
		parameters: T;
		[key: string]: unknown;
	}

	export interface PluginAgentService {
		register(definition: unknown): () => void;
		create(definitionId: string): unknown;
		list(): unknown[];
		get(id: string): unknown;
		send(id: string, text: string, options: { requestId: string; purpose?: PluginCallPurpose }): Promise<unknown>;
		answer(
			id: string,
			toolCallId: string,
			value: unknown,
			options: { requestId: string; purpose?: PluginCallPurpose },
		): Promise<unknown>;
		run(id: string, options: { requestId: string; purpose?: PluginCallPurpose }): Promise<unknown>;
		abort(id: string): void;
		subscribe(id: string, listener: (snapshot: unknown) => void): () => void;
		dispose(): Promise<void>;
	}

	export interface PluginWorkerService {
		register(definition: unknown): () => void;
		start(definitionId: string, input: unknown, options: { requestId: string; purpose?: PluginCallPurpose }): Promise<unknown>;
		list(): unknown[];
		get(id: string): unknown;
		cancel(id: string): void;
		subscribe(id: string, listener: (snapshot: unknown) => void): () => void;
		dispose(): Promise<void>;
	}

	export interface PluginBackendContext {
		readonly manifest: PluginManifest;
		readonly directory: string;
		readonly dataDirectory: string;
		readonly signal: AbortSignal;
		cleanup(dispose: PluginCleanup): void;
		learning: PluginLearningData;
		inference: PluginInference;
		agents: PluginAgentService;
		workers: PluginWorkerService;
		createBackgroundTool<T extends TSchema>(
			context: PluginToolContext,
			definition: PluginBackgroundTool<T>,
		): AgentTool<T>;
		registerInstructions(contribution: PluginInstructions): () => void;
		registerTools(contribution: PluginTools): () => void;
		registerQuestionType<Q extends TSchema, A extends TSchema>(definition: unknown): () => void;
		registerProblemType<Q extends TSchema, S extends TSchema>(definition: unknown): () => void;
		handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>): () => void;
		events: {
			on(listener: (event: ServerEvent) => void): () => void;
			emit(topic: string, data?: unknown): void;
		};
	}

	export interface PluginBackendModule {
		activate(context: PluginBackendContext): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	// ─── Frontend Views, Actions, UI & Shortcuts ─────────────────────────────

	export interface PluginView {
		id: string;
		name: string;
		mount(container: HTMLElement, signal: AbortSignal): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export interface PluginShortcutViewScope {
		readonly sessions?: readonly ("teaching" | "practice")[];
		readonly views?: readonly string[];
	}

	export interface PluginActionShortcut {
		readonly scope: "app" | PluginShortcutViewScope;
		readonly defaultBinding?: string;
	}

	declare const pluginSurfaceTargetBrand: unique symbol;
	export interface PluginSurfaceTarget {
		readonly [pluginSurfaceTargetBrand]: true;
	}

	export interface PluginSessionViewContext {
		readonly sessionId: string;
		readonly kind: "teaching" | "practice";
		readonly title: string;
		readonly messages: readonly LhMessage[];
		readonly transcript: readonly unknown[];
		readonly status: "ready" | "submitted" | "streaming" | "error";
		readonly reconciliation: "ready" | "syncing" | "failed";
		readonly busy: boolean;
		readonly compacting: boolean;
		readonly phase: Phase3 | "practice";
		readonly contextTokens: number | null;
		readonly queuedSteers: readonly { readonly id: string; readonly text: string }[];
		readonly composer: { readonly text: string };
		readonly input: unknown;
	}

	export type PluginPageActionContext =
		| {
				surface: "session";
				sessionId: string;
				kind: "teaching" | "practice";
				surfaceTarget: PluginSurfaceTarget;
				readonly view: PluginSessionViewContext;
		  }
		| { surface: "plugin-view"; pluginId: string; viewId: string }
		| { surface: "app"; pathname: string };

	export type PluginSidePanelContext = (
		| Extract<PluginPageActionContext, { surface: "session" | "plugin-view" }>
		| { surface: "home" }
		| { surface: "draft"; kind: "teaching" | "practice" }
	) & {
		readonly surfaceTarget: PluginSurfaceTarget;
		readonly signal: AbortSignal;
	};

	export interface PluginRegisteredSidePanel {
		id: string;
		title: string;
		mount(
			container: HTMLElement,
			context: PluginSidePanelContext,
		): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export interface PluginSidePanelRegistration {
		open(target?: PluginSurfaceTarget): { dispose(): void };
		dispose(): void;
	}

	export interface PluginRegisteredPageWindow {
		id: string;
		title: string;
		presentation?: "floating" | "surface";
		background?: "dimmed" | "opaque";
		dockable?: boolean;
		mount(
			container: HTMLElement,
			context: PluginSidePanelContext,
		): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export interface PluginPageWindowRegistration {
		open(target?: PluginSurfaceTarget): { dispose(): void };
		close(target?: PluginSurfaceTarget): void;
		dispose(): void;
	}

	export type PluginActionContext =
		| ({ placement: "top-bar" } & Exclude<PluginPageActionContext, { surface: "app" }>)
		| ({ placement: "keyboard" } & PluginPageActionContext)
		| { placement: "sidebar"; surface: "sidebar" }
		| { placement: "graph"; surface: "graph" };

	export interface PluginAction {
		id: string;
		name: string;
		icon?: string;
		readonly shortcut?: PluginActionShortcut;
		disabled?: boolean | ((context: PluginActionContext) => boolean);
		run(context: PluginActionContext): void | Promise<void>;
	}

	export type PluginSelectionSource = { readonly kind: "message"; readonly messageId: string };

	export interface PluginSelection {
		readonly markdown?: string;
		readonly text: string;
		readonly source: PluginSelectionSource;
		readonly selector: Readonly<{ start: number; end: number; prefix: string; suffix: string }>;
		readonly sessionId: string;
		readonly kind: "teaching" | "practice";
		readonly surfaceTarget: PluginSurfaceTarget;
		readonly signal: AbortSignal;
	}

	export interface PluginSelectionAction {
		id: string;
		name: string;
		ariaLabel?: string;
		icon?: string;
		visible?: (selection: PluginSelection) => boolean;
		disabledLabel?: (selection: PluginSelection) => string | null;
		run(selection: PluginSelection): void | Promise<void>;
	}

	export interface PluginTranscriptEntry {
		readonly id: string;
		readonly sessionId: string;
		readonly kind: "message" | "thinking" | "question" | "problem" | "plan" | "artifact" | "tool" | "notice" | "other";
		readonly author?: "tutor" | "learner";
		readonly streaming: boolean;
	}

	export interface PluginTranscriptEntryButton {
		readonly label: string;
		readonly icon?: string;
		readonly disabled?: boolean;
	}

	export interface PluginTranscriptEntryActionContext {
		readonly entry: PluginTranscriptEntry;
		readonly text?: string;
		readonly surfaceTarget: PluginSurfaceTarget;
		readonly signal: AbortSignal;
	}

	export interface PluginTranscriptEntryAction {
		id: string;
		button(entry: PluginTranscriptEntry): PluginTranscriptEntryButton | null;
		run(context: PluginTranscriptEntryActionContext): void | Promise<void>;
	}

	export interface PluginTranscriptEntryActionRegistration {
		refresh(entryId?: string): void;
		dispose(): void;
	}

	export interface PluginTopBarMountContext {
		readonly signal: AbortSignal;
		readonly surfaceTarget: PluginSurfaceTarget;
		readContext(): Extract<PluginActionContext, { placement: "top-bar" }> | undefined;
	}

	export interface PluginTopBarItem {
		id: string;
		label: string;
		sessions?: ("teaching" | "practice")[];
		views?: string[];
		width: number;
		mount(
			container: HTMLElement,
			context: PluginTopBarMountContext,
		): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export type PluginActionPlacement =
		| { id: string; actionId: string; location: "sidebar" | "graph" }
		| {
				id: string;
				actionId: string;
				location: "top-bar";
				sessions?: ("teaching" | "practice")[];
				views?: string[];
				iconOnly?: boolean;
		  };

	export type PluginUiCallback<T = void> = (value: T) => void | Promise<void>;

	export interface PluginWidgetOptions {
		signal: AbortSignal;
	}

	export interface PluginDockableWidgetOptions extends PluginWidgetOptions {
		dockable?: boolean;
	}

	export interface PluginWidgetHandle<Props> {
		update(props: Partial<Props>): void;
		dispose(): void;
	}

	export interface PluginFocusableWidgetHandle<Props> extends PluginWidgetHandle<Props> {
		focus(): void;
	}

	export interface PluginToggleProps {
		label: string;
		checked: boolean;
		onChange: PluginUiCallback<boolean>;
		disabled?: boolean;
		title?: string;
	}

	export interface PluginSelectOption {
		value: string;
		label: string;
		disabled?: boolean;
	}

	export interface PluginSelectProps {
		label: string;
		value: string;
		options: readonly PluginSelectOption[];
		onChange: PluginUiCallback<string>;
		disabled?: boolean;
	}

	export interface PluginSliderProps {
		label: string;
		value: number;
		min: number;
		max: number;
		step?: number;
		display?: string;
		showLabel?: boolean;
		onChange: PluginUiCallback<number>;
		disabled?: boolean;
	}

	export interface PluginCheckboxProps {
		label: string;
		checked: boolean;
		indeterminate?: boolean;
		onChange: PluginUiCallback<boolean>;
		disabled?: boolean;
	}

	export interface PluginTextFieldProps {
		label: string;
		value: string;
		onChange: PluginUiCallback<string>;
		placeholder?: string;
		disabled?: boolean;
		readOnly?: boolean;
	}

	export interface PluginInputProps extends PluginTextFieldProps {
		type?: "text" | "number";
		min?: number;
		max?: number;
		step?: number;
	}

	export interface PluginTextareaProps extends PluginTextFieldProps {
		rows?: number;
	}

	export interface PluginDisclosureProps {
		label: string;
		expanded: boolean;
		onChange: PluginUiCallback<boolean>;
		content: PluginUiContent;
		disabled?: boolean;
	}

	export interface PluginModelValue {
		provider: string;
		id: string;
	}

	export interface PluginModelPickerProps {
		value: PluginModelValue | undefined;
		onChange: PluginUiCallback<PluginModelValue>;
		disabled?: boolean;
	}

	export interface PluginKnowledgePickerProps {
		value: readonly string[];
		onChange: PluginUiCallback<readonly string[]>;
		disabled?: boolean;
	}

	export interface PluginThinkingPickerProps {
		model: PluginModelValue | undefined;
		value: ThinkingLevel | undefined;
		onChange: PluginUiCallback<ThinkingLevel>;
		disabled?: boolean;
	}

	export interface PluginComposerProps {
		value: string;
		onChange: PluginUiCallback<string>;
		onSend: () => void | Promise<void>;
		busy?: boolean;
		onStop?: () => void | Promise<void>;
		canSend?: boolean;
		placeholder?: string;
		autoFocus?: boolean;
	}

	export interface PluginDictationProps {
		disabled?: boolean;
		onTranscript: PluginUiCallback<string>;
	}

	export interface PluginDictationHandle extends PluginWidgetHandle<PluginDictationProps> {
		toggle(): void;
		finish(): Promise<void>;
		cancel(): void;
	}

	export interface PluginStandardComposerProps {
		composer: PluginComposerProps;
		model: PluginModelPickerProps;
		thinking: PluginThinkingPickerProps;
		dictation: PluginDictationProps;
	}

	export interface PluginButtonColorState {
		background?: string;
		text?: string;
		border?: string;
	}

	export interface PluginButtonColors extends PluginButtonColorState {
		hover?: PluginButtonColorState;
		active?: PluginButtonColorState;
		focusVisible?: PluginButtonColorState & { ring?: string };
		disabled?: PluginButtonColorState;
	}

	export interface PluginButtonProps {
		label: string;
		icon?: string;
		iconOnly?: boolean;
		onClick: () => void | Promise<void>;
		disabled?: boolean;
		variant?: "default" | "destructive" | "outline" | "secondary" | "ghost" | "link" | "custom";
		colors?: PluginButtonColors;
		size?: "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";
		title?: string;
	}

	export interface PluginBadgeProps {
		text: string;
		color?: string;
	}

	export type PluginUiContent =
		| HTMLElement
		| ((container: HTMLElement, signal: AbortSignal) => void | (() => void) | Promise<void | (() => void)>);

	export interface PluginMarkdownProps {
		text: string;
	}

	export interface PluginHighlightCodeProps {
		text: string;
		language: string;
	}

	export interface PluginCodeHighlightRange {
		readonly from: number;
		readonly to: number;
		readonly light: string | null;
		readonly dark: string | null;
	}

	export type PluginHighlightCodeResult =
		| { readonly status: "highlighted"; readonly ranges: readonly PluginCodeHighlightRange[] }
		| { readonly status: "plain"; readonly reason: "unsupported-language" | "too-large" | "unavailable" };

	export interface PluginWorkerResultProps {
		label: string;
		status: "succeeded" | "failed" | "cancelled" | "interrupted";
		text: string;
		content?: PluginUiContent;
		presentation?: "collapsed" | "card" | "plain";
	}

	export interface PluginSurfaceProps {
		title: string;
		background?: "dimmed" | "opaque";
		content: PluginUiContent;
		onClose?: () => void | Promise<void>;
	}

	export interface PluginFloatingWindowProps {
		title: string;
		content: PluginUiContent;
		onClose?: () => void | Promise<void>;
	}

	export interface PluginSidePanelProps {
		title: string;
		content: PluginUiContent;
		onClose?: () => void | Promise<void>;
	}

	export interface PluginDialogProps {
		title: string;
		content: PluginUiContent;
		onClose?: () => void | Promise<void>;
	}

	export interface PluginMenuItem {
		key: string;
		label: string;
		disabled?: boolean;
		onSelect: () => void | Promise<void>;
	}

	export interface PluginMenuProps {
		items: PluginMenuItem[];
		label?: string;
		preferredSide?: "up" | "down";
		onClose?: () => void | Promise<void>;
	}

	export interface PluginPopoverProps {
		title: string;
		content: PluginUiContent;
		preferredSide?: "up" | "down";
		align?: "left" | "right";
		onClose?: () => void | Promise<void>;
	}

	interface PluginSettingsRowBase<T> {
		key: string;
		label: string;
		description?: string;
		value: T;
		onChange: PluginUiCallback<T>;
		validate?: (value: T) => string | undefined;
		disabled?: boolean;
	}

	export type PluginSettingsRow =
		| (PluginSettingsRowBase<boolean> & { type: "toggle" })
		| (PluginSettingsRowBase<string> & { type: "text" })
		| (PluginSettingsRowBase<string> & { type: "dropdown"; options: { value: string; label: string }[] })
		| (PluginSettingsRowBase<number> & { type: "number" | "slider"; min?: number; max?: number; step?: number });

	export interface PluginSettingsSchema {
		rows: PluginSettingsRow[];
	}

	export type PluginSettingsRegistration = PluginView["mount"] | PluginSettingsSchema;

	export interface PluginUi {
		registerEditorTabHandler(
			editor: HTMLElement,
			handle: (event: KeyboardEvent) => boolean,
			options: PluginWidgetOptions,
		): { dispose(): void };
		mountModelPicker(
			container: HTMLElement,
			props: PluginModelPickerProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginModelPickerProps>;
		mountThinkingPicker(
			container: HTMLElement,
			props: PluginThinkingPickerProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginThinkingPickerProps>;
		mountKnowledgePicker(
			container: HTMLElement,
			props: PluginKnowledgePickerProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginKnowledgePickerProps>;
		mountComposer(
			container: HTMLElement,
			props: PluginComposerProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginComposerProps>;
		mountDictation(
			container: HTMLElement,
			props: PluginDictationProps,
			options: PluginWidgetOptions,
		): PluginDictationHandle;
		mountStandardComposer(
			container: HTMLElement,
			props: PluginStandardComposerProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginStandardComposerProps>;
		mountButton(
			container: HTMLElement,
			props: PluginButtonProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginButtonProps>;
		mountBadge(
			container: HTMLElement,
			props: PluginBadgeProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginBadgeProps>;
		mountToggle(
			container: HTMLElement,
			props: PluginToggleProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginToggleProps>;
		mountSelect(
			container: HTMLElement,
			props: PluginSelectProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginSelectProps>;
		mountSlider(
			container: HTMLElement,
			props: PluginSliderProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginSliderProps>;
		mountSegmentedControl(
			container: HTMLElement,
			props: PluginSelectProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginSelectProps>;
		mountCheckbox(
			container: HTMLElement,
			props: PluginCheckboxProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginCheckboxProps>;
		mountInput(
			container: HTMLElement,
			props: PluginInputProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginInputProps>;
		mountTextarea(
			container: HTMLElement,
			props: PluginTextareaProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginTextareaProps>;
		mountDisclosure(
			container: HTMLElement,
			props: PluginDisclosureProps,
			options: PluginWidgetOptions,
		): PluginFocusableWidgetHandle<PluginDisclosureProps>;
		mountSettingsRows(
			container: HTMLElement,
			props: PluginSettingsSchema,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginSettingsSchema>;
		mountMarkdown(
			container: HTMLElement,
			props: PluginMarkdownProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginMarkdownProps>;
		highlightCode(
			props: PluginHighlightCodeProps,
			options: PluginWidgetOptions,
		): Promise<PluginHighlightCodeResult>;
		mountTree(container: HTMLElement, tree: unknown, options: PluginWidgetOptions): PluginWidgetHandle<unknown>;
		mountWorkerResult(
			container: HTMLElement,
			props: PluginWorkerResultProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginWorkerResultProps>;
		openMenu(
			anchor: HTMLElement,
			props: PluginMenuProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginMenuProps>;
		openPopover(
			anchor: HTMLElement,
			props: PluginPopoverProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginPopoverProps>;
		openDialog(props: PluginDialogProps, options: PluginWidgetOptions): PluginWidgetHandle<PluginDialogProps>;
		openSurface(
			props: PluginSurfaceProps,
			options: PluginDockableWidgetOptions,
		): PluginWidgetHandle<PluginSurfaceProps>;
		openSurface(
			target: PluginSurfaceTarget,
			props: PluginSurfaceProps,
			options: PluginDockableWidgetOptions,
		): PluginWidgetHandle<PluginSurfaceProps>;
		openFloatingWindow(
			props: PluginFloatingWindowProps,
			options: PluginDockableWidgetOptions,
		): PluginWidgetHandle<PluginFloatingWindowProps>;
		openFloatingWindow(
			target: PluginSurfaceTarget,
			props: PluginFloatingWindowProps,
			options: PluginDockableWidgetOptions,
		): PluginWidgetHandle<PluginFloatingWindowProps>;
		openSidePanel(
			props: PluginSidePanelProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginSidePanelProps>;
		openSidePanel(
			target: PluginSurfaceTarget,
			props: PluginSidePanelProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginSidePanelProps>;
	}

	export interface PluginCodeBlockProps {
		language: string;
		source: string;
		meta: string;
		incomplete: boolean;
		signal: AbortSignal;
	}

	export interface PluginCodeBlockRenderer {
		language: string;
		mount(
			container: HTMLElement,
			block: PluginCodeBlockProps,
		): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export interface PluginToolRenderProps {
		toolName: string;
		toolCallId: string;
		input: unknown;
		state: "input-streaming" | "input-available" | "output-available" | "output-error";
		output?: unknown;
		errorText?: string;
		result?: Pick<ToolResultMessage, "content" | "details" | "isError">;
		background?: PluginBackgroundMeta;
		signal: AbortSignal;
	}

	export interface PluginToolRenderer {
		toolName: string;
		backgroundPresentation?: "collapsed" | "card" | "plain";
		mount(
			container: HTMLElement,
			tool: PluginToolRenderProps,
		): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export type PluginInlineDecoratorScope =
		| "teaching:settled"
		| "teaching:prompt"
		| "practice:settled"
		| "practice:prompt";

	export interface PluginInlineDecorationRange {
		start: number;
		end: number;
		key: string;
	}

	export interface PluginInlineDecoratorMatchContext {
		readonly scope: PluginInlineDecoratorScope;
	}

	export interface PluginInlineDecoratorEvent {
		readonly element: HTMLElement;
		readonly key: string;
		readonly matchedText: string;
		readonly scope: PluginInlineDecoratorScope;
		readonly sourceMessageId?: string;
		readonly inputType: "mouse" | "pen" | "touch" | "keyboard";
	}

	export interface PluginInlineDecorator {
		id: string;
		scopes?: readonly PluginInlineDecoratorScope[];
		match(text: string, context: PluginInlineDecoratorMatchContext): readonly PluginInlineDecorationRange[];
		onEnter?(event: PluginInlineDecoratorEvent): void;
		onLeave?(event: PluginInlineDecoratorEvent): void;
		onActivate?(event: PluginInlineDecoratorEvent): void;
	}

	export interface PluginSelectionContext {
		readonly text: string;
		readonly sourceMessageId: string;
		readonly sessionId: string;
		readonly sessionKind: "teaching" | "practice";
		readonly selector: Readonly<{
			text: string;
			start: number;
			end: number;
			prefix: string;
			suffix: string;
		}>;
	}

	export interface LegacyPluginSelectionAction {
		id: string;
		label: string;
		ariaLabel?: string;
		icon?: string;
		when?(context: PluginSelectionContext): boolean;
		run(context: PluginSelectionContext): boolean | void | Promise<boolean | void>;
	}

	export interface PluginOpenSideChatOptions {
		sourceMessageId?: string;
		quote?: string;
		draft?: string;
		anchor?: HTMLElement | null;
	}

	export interface PluginFrontendContext {
		readonly manifest: PluginManifest;
		readonly signal: AbortSignal;
		cleanup(dispose: PluginCleanup): void;
		registerView(view: PluginView): () => void;
		registerSidePanel(panel: PluginRegisteredSidePanel): PluginSidePanelRegistration;
		registerPageWindow(window: PluginRegisteredPageWindow): PluginPageWindowRegistration;
		registerAction(action: PluginAction): () => void;
		placeAction(placement: PluginActionPlacement): () => void;
		registerTopBarItem(item: PluginTopBarItem): () => void;
		refreshActions(): void;
		registerSelectionAction(action: PluginSelectionAction): () => void;
		registerSelectionAction(action: LegacyPluginSelectionAction): () => void;
		registerTranscriptEntryAction(action: PluginTranscriptEntryAction): PluginTranscriptEntryActionRegistration;
		registerSubmissionInterceptor(definition: unknown): () => void;
		refreshSubmissions(): void;
		registerSettings(mount: PluginView["mount"]): () => void;
		registerSettings(schema: PluginSettingsSchema): PluginWidgetHandle<PluginSettingsSchema>;
		registerSettings(
			settings: PluginSettingsRegistration,
		): (() => void) | PluginWidgetHandle<PluginSettingsSchema>;
		readonly ui: PluginUi;
		registerCodeBlock(renderer: PluginCodeBlockRenderer): () => void;
		registerToolRenderer(renderer: PluginToolRenderer): () => void;
		registerQuestionRenderer(renderer: unknown): () => void;
		registerProblemRenderer(renderer: unknown): () => void;
		registerInlineDecorator(decorator: PluginInlineDecorator): () => void;
		refreshInlineDecorators(): void;
		call<T = unknown>(operation: string, input?: unknown): Promise<T>;
		readonly documents: {
			toMarkdown(file: File, options?: { signal?: AbortSignal }): Promise<{ name: string; markdown: string; notices: string[] }>;
			pdfInfo(file: File | Blob, options?: { signal?: AbortSignal }): Promise<PluginPdfInfo>;
			renderPdfPage(file: File | Blob, options: PluginPdfRenderOptions): Promise<PluginPdfRenderResult>;
		};
		onNotification(listener: (event: PluginNotification) => void): () => void;
		onAppEvent(listener: (event: ServerEvent) => void): () => void;
		onResync(listener: () => void): () => void;
		app: {
			pathname(): string;
			openSession(id: string): void;
			openHome(): void;
			openView(id: string): void;
			openSettings(): void;
			openSideChat(options?: PluginOpenSideChatOptions): boolean;
		};
	}

	export interface PluginFrontendModule {
		activate(context: PluginFrontendContext): void | PluginCleanup | Promise<void | PluginCleanup>;
	}
}
