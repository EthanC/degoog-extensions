# Proton Translate

Translates text between 75 languages on the results page, using [Proton Translate](https://developer.proton.me/translate-api). A search such as `translate good morning to french` shows the text, its translation and the language Proton detected, with a button to copy the result. Visitors can also type in the panel, pick other languages and swap them. The plugin needs your own Proton API key and shows nothing until one is set (see [Settings](#settings)). It is not made or endorsed by Proton.

<div align="center">
    <img width="800" alt="Proton Translate panel translating good morning from English to French in dark mode" src="./screenshots/1.webp" />
</div>

## Triggers

| Query | What you get |
| --- | --- |
| `translate good morning to french` | The text translated into the language named after `to`, `into` or `in`. Proton detects the language of the text. |
| `translate bonjour` | Without a language, the text is translated into the visitor's own, taken from their browser. |
| `translate guten morgen from german to english` | `from` names the language of the text, before or after the target language. |
| `translate "to be or not to be" to german` | Quotes mark the text, so words such as `to` or a language name inside it stay part of it. |
| `how do you say thank you in japanese` | Also `how to say`, `how do i say` and `how would you say`, always with `in` and a language. |
| `bonjour translate to english` | `translate` may follow the text when a language comes after it. |
| `english to spanish` | Two languages and no text open an empty translator with both set. `english to spanish translator`, `translate to german` and `spanish translator` work the same way. |
| `translate` | An empty translator. So do `translator`, `proton translate` and searches about tools, such as `translate app`. |
| `good morning in italian` | Only with **Match "… in <language>" on its own** turned on. `what is hello in spanish` works then too. |

Languages go by their English names (`german`, `brazilian portuguese`, `simplified chinese`), a few other common names (`farsi`, `tagalog`, `mandarin`) and some of their own names (`deutsch`, `español`, `français`). Language codes such as `de` are not read, because `it`, `no` and `is` are words too.

Every word of a search has to fit one of these forms. `english to spanish dictionary`, `translation services`, `lost in translation` and `how to say no` show nothing. Neither do searches with operators (`site:`), `!bangs`, web addresses on their own, or texts without letters or longer than the limit you set.

When a search names no language and the text is already in the visitor's own, the panel asks for another language instead of repeating the text.

## Settings

- **Proton API key**: create one under **API keys** at [account.proton.me/translate/api-usage](https://account.proton.me/translate/api-usage). The key needs a Proton plan that includes the Lumo API, and translations are paid from that plan's credits (5 credits per million characters when this was written). It is stored as a secret and never sent to the browser. Until a key is set nothing is translated and visitors see no panel.
- **Translate into**: the language for searches that name none. By default this is the visitor's browser language, or English when Proton doesn't offer it.
- **Formality**: ask for formal or informal translations in languages that make the difference. By default the translation follows the original.
- **Longest text**: the most characters one translation may have, 500 by default. Longer texts are not sent.
- **Daily character limit**: the most characters sent to Proton per day (UTC) for all visitors together, 100,000 by default. `0` turns it off.
- **Match "… in <language>" on its own**: also translate searches without the word translate, such as `good morning in italian`. Off by default, because `news in german` then shows a translation too.
- **Let visitors type in the panel**: show the text box, the language menus and the Translate button. When it's off, the panel only shows what was searched for and the empty translator never opens.
- **Position**: at a glance by default. Above results is also available.

## Costs and limits

Your key pays for every translation, and degoog's slot endpoints are public, so the plugin limits what it sends:

- Each translation is cached for an hour in degoog's cache, and two renders of one search share a single request.
- At most 30 translations a minute go to Proton for all visitors together, 8 a minute for one visitor, and 4 at a time.
- The daily character limit above counts what Proton billed. Failed requests are not billed by Proton and not counted.
- After a rejected key, an account without Lumo API access or without credits, nothing is sent for ten minutes or until you change the key. After three server errors within a minute, nothing is sent for five minutes.
- The panel's own requests need a token that is issued with each panel and expires after six hours, so another website can't spend your credits through a visitor's browser.

When a translation can't be made, the panel says it is unavailable, busy or over the day's limit. Signed-in admins also see whether Proton rejected the key, the account has no access or the credits ran out. When no key is set, or the saved one has characters a key can't have, a signed-in admin who searches for a translation gets a note that says so, and visitors get nothing. Both need a degoog version that tells plugins who is signed in (1.3.0 does).

## Privacy

Only the text to translate, the language codes and the formality setting are sent to Proton (`translate-api.proton.me`), with your API key. The rest of the search is not sent. A search is sent only when it matches one of the forms above, and nothing is sent while someone types in the panel until they press Translate, change a language or press Ctrl+Enter.

Requests come from your degoog server through its outgoing connection, so proxy and transport settings apply and visitors' IP addresses never reach Proton. Translations are kept for an hour in degoog's cache, under a hash of the text and languages. To count each visitor's translations, the plugin keeps a keyed hash of their IP address in memory for a minute. Nothing is logged except a one-line warning without any search text when Proton refuses the key or the account.

Proton says it keeps no logs of translated text and doesn't train on it. See its [privacy policy](https://proton.me/legal/privacy) for the terms that apply to your account.

## No-JS mode

On the `/nojs` page the panel shows the text and its translation without the text box, menus or buttons. The page waits up to about eight seconds for Proton before it says the translation took too long. The empty translator needs JavaScript and doesn't show there.
