/**
 * What guessing starts with (security audit 2026-12-29, fifteenth round): words that passwords are made of most often, in English
 * and Dutch, and rows of characters. Small on purpose, as it is in the web app: a cracking list has millions more.
 */
export const COMMON_WORDS: ReadonlySet<string> = new Set(
  `password passwort passwd passw pass wachtwoord geheim secret welkom welcome hallo hello letmein login logon inloggen admin administrator beheer root user
  guest gast test tester testing demo default changeme changeit master access account online internet computer laptop windows
  google facebook twitter instagram youtube microsoft samsung iphone android apple amazon netflix linkedin whatsapp vault bitwarden
  iloveyou ilove loveyou loveme lovely love liefde lief schatje schat kusje sweet sweetheart angel engel baby babygirl honey princess prinses prince
  queen king koning koningin family familie mother mama papa moeder vader forever freedom vrijheid whatever nothing trustno1 trust believe
  sunshine zonnetje flower bloem bloemen rainbow summer winter spring autumn zomer lente herfst sunday monday tuesday wednesday thursday friday
  saturday zondag maandag dinsdag woensdag donderdag vrijdag zaterdag january february march april june july august september october
  november december januari februari maart juni juli augustus oktober
  dragon draak monkey aapje tiger tijger tigger lion leeuw eagle falcon wolf bear panda butterfly vlinder dolphin dolfijn turtle horse paard
  paarden poes poesje kitty kitten puppy hond hondje buster maggie bailey molly bella rocky
  football voetbal soccer hockey baseball basketball tennis golf ajax feyenoord twente arsenal chelsea liverpool barcelona
  realmadrid juventus manchester yankees lakers cowboys steelers ranger rangers player gamer gaming minecraft fortnite roblox pokemon pikachu naruto
  starwars startrek matrix batman superman spiderman ironman marvel harrypotter gandalf hobbit zelda mario
  michael jennifer jordan daniel thomas robert george charlie andrew michelle jessica ashley amanda nicole hunter joshua matthew anthony
  william james john david richard joseph christopher elizabeth victoria samantha patrick martin steven kevin brandon justin alexander
  alexandra taylor hannah sophie lisa emma anna maria peter pieter johan willem hendrik jeroen sander bart daan sanne fleur kees henk
  killer ninja warrior knight pirate hacker monster zombie phantom shadow ghost devil demon heaven hell jesus christ church blessed faith
  mustang corvette ferrari porsche mercedes yamaha harley honda toyota bmw audi volvo
  cookie koekje cheese kaas chocolate chocola banana banaan orange apples appel cherry kersen pepper peper ginger coffee koffie pizza biertje whiskey
  purple yellow silver zilver golden gold goud diamond diamant crystal thunder lightning storm phoenix galaxy
  star stars money geld business company bedrijf school college student leraar teacher doctor dokter police politie
  amsterdam rotterdam utrecht eindhoven groningen nederland holland belgie london paris berlin newyork america england canada australia texas
  fuckyou fuck fucking shit asshole bitch pussy sexy sexsex blink182 slipknot metallica nirvana eminem beatles abc123 aaa111 qwerty123`.split(/\s+/),
);

/** Read from left to right and back, from anywhere: rows of the keyboard (also AZERTY and QWERTZ), its columns, and the alphabet. */
const ROWS = [
  "abcdefghijklmnopqrstuvwxyz",
  "01234567890",
  "qwertyuiop",
  "asdfghjkl",
  "zxcvbnm",
  "azertyuiop",
  "qsdfghjklm",
  "wxcvbn",
  "qwertzuiop",
  "yxcvbnm",
  "1qaz2wsx3edc4rfv5tgb6yhn7ujm",
  "qazwsxedcrfvtgbyhnujm",
  "zaq1xsw2cde3vfr4bgt5",
  "1q2w3e4r5t6y7u8i9o0p",
  "q1w2e3r4t5y6u7i8o9p0",
  "a1b2c3d4e5f6g7h8i9",
  "!@#$%^&*()",
];
export const COMMON_ROWS: readonly string[] = [...ROWS, ...ROWS.map((r) => [...r].reverse().join(""))];
