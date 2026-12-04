import type { Shape } from "../keys";
import { common } from "./common";
import { settings } from "./settings";
import { chat } from "./chat";
import { threads } from "./threads";
import { bot } from "./bot";
import { npc } from "./npc";
import { environment } from "./environment";
import { connection } from "./connection";
import { secrets } from "./secrets";
import { connectors } from "./connectors";
import { machines } from "./machines";
import { tasks } from "./tasks";
import { terminals } from "./terminals";
import { envFiles } from "./env-files";
import { ports } from "./ports";
import { inputs } from "./inputs";
import { botcard } from "./botcard";
import { health } from "./health";

/** 中文 (A45): the parts of the English reference, put together the same way. */
export const zh: Shape = { ...common, ...settings, ...chat, ...threads, ...bot, ...npc, ...environment, ...connection, ...secrets, ...connectors, ...machines, ...tasks, ...terminals, ...envFiles, ...ports, ...inputs, ...botcard, ...health };
