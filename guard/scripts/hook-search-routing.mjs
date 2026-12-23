import { runHook, isMain, validateSessionId } from '../lib/hookio.mjs';
import { isSubagent } from '../lib/read-hygiene.mjs';
import { MAIN_SEARCH_LIMIT, classifySearch, exploreHasSerena, openState } from '../lib/search-routing.mjs';

const SERENA_PREFIX = 'mcp__serena__';

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `aStack Guard (search routing): ${reason}`,
    },
  };
}

function inMainChat(input, session, dataDir) {
  const prompt = validateSessionId(input.prompt_id);
  if (!prompt) return null;
  const key = `${session}.${prompt}`;

  if (input.tool_name === 'Agent') {
    if (input.tool_input?.subagent_type !== 'Explore') return null;
    const state = openState(dataDir);
    state.mark(`${key}.handed-off`);
    state.log({ event: 'handed-off', session, afterBlock: state.has(`${key}.blocked`) });
    return null;
  }

  if (!classifySearch(input.tool_name, input.tool_input, input.cwd)) return null;
  const state = openState(dataDir);
  if (state.has(`${key}.handed-off`)) return null;
  if (state.bump(`${key}.count`) <= MAIN_SEARCH_LIMIT) return null;
  if (!state.claim(`${key}.blocked`)) return null;
  state.log({ event: 'blocked-main', session });
  return deny(
    `this request has already run ${MAIN_SEARCH_LIMIT} code searches in the main chat. Hand the question to the Explore subagent `
    + '(Agent tool, subagent_type "Explore"). It searches in its own context and has Serena for definitions and callers. '
    + 'Give it the question to answer, not a search pattern. '
    + 'This block fires once per request: if only one specific lookup is left, run it again and it will go through.',
  );
}

function inExplore(input, session, dataDir) {
  const agent = validateSessionId(input.agent_id);
  if (!agent || input.agent_type !== 'Explore') return null;
  const key = `${session}.${agent}`;

  if (input.tool_name?.startsWith(SERENA_PREFIX)) {
    const state = openState(dataDir);
    state.mark(`${key}.serena`);
    state.log({ event: 'serena-call', session, agent, tool: input.tool_name.slice(SERENA_PREFIX.length) });
    return null;
  }

  const symbol = classifySearch(input.tool_name, input.tool_input, input.cwd)?.symbol;
  if (!symbol) return null;
  const state = openState(dataDir);
  if (state.has(`${key}.serena`) || !state.claim(`${key}.blocked`)) return null;
  state.log({ event: 'blocked-explore', session, agent });
  return deny(
    `"${symbol}" looks like a code symbol. Use ${SERENA_PREFIX}find_symbol for its definition, or `
    + `${SERENA_PREFIX}find_referencing_symbols for its callers. This block fires once per run: if Serena is unavailable, `
    + 'does not support this language, or you need plain text matches, run the search again and it will go through.',
  );
}

export function handle(input, { dataDir, env }) {
  const session = validateSessionId(input?.session_id);
  if (!session || !exploreHasSerena(env)) return null;
  return isSubagent(input) ? inExplore(input, session, dataDir) : inMainChat(input, session, dataDir);
}

if (isMain(import.meta.url)) {
  await runHook('hook-search-routing', handle);
}
