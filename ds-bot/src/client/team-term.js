// What the interface calls a member of the team. Every locale names it "Bot" in the
// strings, so the word the user chooses replaces it in the copy that comes back from
// `t()` and `hostText()`. Code, tool names, files and anything a model sees keep "Bot":
// this changes what the interface says, not what the team is stored as.
//
// DS Bot keeps its name, and the Main Bot keeps its role title. They are the product and
// the role a member holds, not the member itself, so a team of assistants still reads
// "DS Bot" and "Main Agent".
import { DEFAULT_TEAM_TERM } from '../shared/team-term.js'

export const TEAM_TERMS = [
  { id: 'bot', label: 'Bot', plural: 'Bots', role: 'Main Bot', roles: 'Main Bots' },
  { id: 'agent', label: 'Agent', plural: 'Agents', role: 'Main Agent', roles: 'Main Agents' },
  { id: 'assistant', label: 'Assistant', plural: 'Assistants', role: 'Main Assistant', roles: 'Main Assistants' },
  { id: 'employee', label: 'Employee', plural: 'Employees', role: 'Main Employee', roles: 'Main Employees' },
  { id: 'coworker', label: 'Coworker', plural: 'Coworkers', role: 'Main Coworker', roles: 'Main Coworkers' },
]

export const DEFAULT_TERM = DEFAULT_TEAM_TERM

export function termOf(id) {
  return TEAM_TERMS.find(term => term.id === id) ?? TEAM_TERMS[0]
}

// The words the copy comes in. Every locale writes the member as "Bot", so the source
// forms do not depend on the term the user chose; only the replacement does.
const SOURCE_FORMS = { 'Main Bots': 'roles', 'Main Bot': 'role', Bots: 'plural', Bot: 'label' }

// "An" before a vowel and "a" before anything else, so a chosen word still reads as a
// sentence: "an Employee", but "a Coworker".
const article = (word, initial) => {
  const wanted = /^[aeiou]/i.test(word) ? 'an' : 'a'
  const cased = initial === initial.toUpperCase() ? wanted[0].toUpperCase() + wanted.slice(1) : wanted
  return `${cased} ${word}`
}

// One pass over the copy. The article in front of a term is settled with it, so "a Bot"
// becomes "an Employee"; a term inside a longer name, in a plural, or in the product name
// "DS Bot" is never taken for the word.
const escape = word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function termPattern() {
  const forms = Object.keys(SOURCE_FORMS).map(escape).join('|')
  return new RegExp(`(?<![\\w])(?<!DS )(?:(an|An|a|A)\\s+)?(${forms})(?![\\w])`, 'g')
}

export function applyTerm(text, term) {
  if (typeof text !== 'string' || term.id === DEFAULT_TERM) return text
  return text.replace(termPattern(), (whole, leading, word) => {
    const form = term[SOURCE_FORMS[word]] ?? term.label
    return leading === undefined ? form : article(form, leading[0])
  })
}
