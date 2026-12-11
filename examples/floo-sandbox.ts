import {AIbitat} from '../src'
import {cli, flooSandbox} from '../src/plugins'

// Requires FLOO_KEY (a Floo API key, https://getfloo.com) in the
// environment, plus the usual provider key for the model.
export const aibitat = new AIbitat({
  model: 'gpt-4',
})
  .use(cli())
  .use(flooSandbox())
  .agent('client', {
    interrupt: 'ALWAYS',
    role: 'You are a human assistant. Reply "TERMINATE" when there is a correct answer or there`s no answer to the question.',
  })
  .agent('coder', {
    role: `You are a programmer. When a question needs code to be run or a
    result to be verified, run it with the floo-sandbox function instead of
    guessing, and report what the sandbox actually printed.`,
    functions: ['floo-sandbox'],
  })

if (import.meta.main) {
  await aibitat.start({
    from: 'client',
    to: 'coder',
    content: `What is the 20th Fibonacci number? Verify it by running code.`,
  })
}
