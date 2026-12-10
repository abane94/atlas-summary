import fs from 'fs';
import path from 'path';
import { setting } from './config.ts';
import { transcriptsDir } from './paths.ts';

const regexFn = (text) => new RegExp(text, 'ig');
const regexFnCase = (text) => new RegExp(text, 'g');

const typeoMap = {
    'hoard room': ['horde room'].map(regexFn),
    'Haven Hold': ['Haven Hordes', '\\bHaven Horde\\b'].map(regexFn),
    'Sunder Chase': ['Thunder Chase'].map(regexFn),

    Gerk: ['\\bSkirk\\b', '\\bGirk\\b', 'Virk', 'Burke', 'Skeletorrrrrrrrrr', '\\bKirk\\b', 'Greg', 'Gurk', 'Guck', 'Kerrick', 'Gert', 'Gurks', '\\bDirk\\b', '\\bGerg\\b', '\\bUrk\\b', '\\bBurk\\b', '\\bGirks\\b', '\\bSkerk\\b', '\\bGurkhore\\b', '\\bGerkhore\\b'].map(regexFn),
    Ciri: ['Siri', '\\bKyle\\b', '\\bSyria\\b'].map(regexFn),
    Vecna: ['Vecta', 'Bechna', 'Vacna', '\\bFecna\\b'].map(regexFn),
    // Galixta/Galixtar is a different person. Keep those spellings out of this list.
    Grixto: ['Erixto', 'Erxito', '\\bGorixdale\\b', 'Gal Gorixto', '\\bGarixto\\b', '\\bKarixto\\b', '\\bGrickstone\\b', '\\bGGrixto\\b'].map(regexFn),
    Nevarr: ['Navar'].map(regexFn),
    Ire: ['Tryr', '\\bTyr\\b'].map(regexFn),
    Nira: ['Nereana'].map(regexFn),
    // 'Plymouth Gawater': ['Pliveth'].map(regexFn),
    'Plymouth': ['Pliveth', 'Klymouth', 'Clymouth'].map(regexFn),
    'Gawater': ['Guile water', 'Guilewater', 'Guy Water', 'Gowater'].map(regexFn),
    // "Jotun Prime" before bare "Jotun", so the person is not rewritten as the place.
    'Juten Prime': ['Yoden Prime', 'Jotun Prime', 'Jotin Prime'].map(regexFn),
    Jotunheim: ['\\bJotun\\b', 'Jogelheim', 'Jagelheim', 'Jogoheim'].map(regexFn),
    // Silen/Silon/silin must be whole words. Otherwise "Silent" becomes "Sylant".
    Sylan: [...['Leotin', '"Triple Champ"-E-Tan', '\\bSilen\\b', '\\bSilon\\b', '\\bsilin\\b', '\\bSilan\\b', 'Zylin'].map(regexFn), regexFnCase('\\bSilent\\b')],
    Araden: ['\\bRaiden\\b', '\\bRaedon\\b', '\\bRayoden\\b', '\\bBrayaden\\b', 'Ray Itin'].map(regexFn),
    Navi: ['Navee', 'Narvee', 'na V '].map(regexFn),
    Ivellio: ['Ivellion', 'Vilios'].map(regexFn),
    Glimmen: ['Clement', 'Clemin', 'Glimmund', 'Glimond', 'Glimmond', 'Lemon', '\\bGlimmind\\b', '\\bGlimmin\\b', '\\bGlimmand\\b', '\\bGlimind\\b', 'Glimmend'].map(regexFn),
    Mahali: ['Bahali'].map(regexFn),
    Elrus: ['Elris', "Elder's", '\\bElruss\\b', '\\bBellers\\b'].map(regexFn),
    Atlas: ['Atlantic'].map(regexFn),
    Feldspar: ['Feld Space', 'Feldspietes', 'Welt spar', 'Felsba', 'Beld Spar', 'Fell spa'].map(regexFn),
    Renard: ['Bernard'].map(regexFn),
    Emhet: [...['\\bEmet\\b', '\\bAmet\\b', '\\bEmmet\\b'].map(regexFn), regexFnCase('\\bMet\\b')],
    Langdale: ['Lyingdale'].map(regexFn),
    'Pitel': ['Patel', 'Petel'].map(regexFn),
    'Gilbrick': ['Gilbricks', 'Kilbrick', 'Kill Brick', 'kill bricks', 'Gilbert'].map(regexFn),
    'Mit-gar': ['Mitgar', 'Mid Guard'].map(regexFn),
    'Lith': [regexFnCase('\\bLif\\b'), regexFn('\\bLithe\\b')],
    'La-rel': ['Lorel', 'Laurel', 'Tollerel', 'Thorell'].map(regexFn),
    'Al Kurin': ['Alcurin', 'L curin', '\\bAl Kirin\\b', '\\bAlkurin\\b'].map(regexFn),
    Raskina: ['Rex Kina'].map(regexFn),
    // Capital Nick/Nicks only. Lowercase "nick" is "nix nay" in "the nick ix nay".
    Nyx: [regexFnCase('\\bNicks\\b'), regexFnCase('\\bNick\\b'), regexFnCase('\\bNix\\b')],
    // Longer Carlkin mishearings before bare Carl, and "Carl can't" before "Carl can".
    Carlkin: ['Carl can\'t s', '\\bCarlton\\b', '\\bCarl can\\b', 'Carla Kid', 'Carl Kid', '\\bCarl Clinton\\b', 'Carl, Ken', '\\bCarl Ken\\b', 'Carl again', 'Carl could', 'Carl Carlkin', 'Carl Kn'].map(regexFn),
    dragonborn: ['dragon bore'].map(regexFn),
    phylactery: ['\\bpellactery\\b', '\\bflactory\\b'].map(regexFn),
    lich: ['\\bslich\\b'].map(regexFn),

    'The DM': ['Tongatank'],
    'Walker': ['bbobrien', regexFnCase('\\bB Man\\b')],
    // Aris and Eric are case-sensitive so they do not match inside charisma or generic. org stays insensitive.
    'Ord': [regexFnCase('\\bAris\\b'), regexFnCase('\\bEric\\b'), ...['\\bEris\\b', '\\bOrde\\b', '\\borg\\b', '\\bOrb\\b', '\\bAeris\\b', '\\bOrdin\\b'].map(regexFn)],
    'Dana': ['Danae', 'Beccaaaaa', '\\bIberka\\b', '\\bEcco\\b'].map(regexFn),
    'Kit Anger': ['Kit Angel'].map(regexFn),
    'New Navel': ['Nuneville', 'New Nivelle'].map(regexFn),
    'Sea of Nyx': ['Sea of Nicks?\\b'].map(regexFn),
    Alanboo: ['\\bAlamboo\\b', 'Callan Boo'].map(regexFn),
    'Twin Peaks': ['Twid Peaks'].map(regexFn),
    'Bouncing Betty': ['bouncing beddies', 'bouncing bedding', 'bouncing beddy', '\\bBouncing Benny\\b', 'bouncy and Betty'].map(regexFn),

}

// loads transcript given date
export const loadTranscript = async (date) => {
  const recapPath = path.join(transcriptsDir(), date, 'recap.md');
  const recap = fs.existsSync(recapPath) ? fs.readFileSync(recapPath, 'utf8') : '';
  const transcript = fs.readFileSync(path.join(transcriptsDir(), date, 'transcript.md'), 'utf8');
  const totalLines = transcript.split('\n').length;
  console.log(`Total lines: ${totalLines}`);
  return { recap, transcript };
}

// cleanup transcript
export const cleanupTranscript = (transcript) => {
    for (const [key, values] of Object.entries(typeoMap)) {
        for (const value of values) {
            transcript = transcript.replaceAll(value, key);
        }
    }
    return transcript;
}

/** Messages are separated by blank lines. Empty ones are dropped. */
export const transcriptMessages = (transcript) =>
    cleanupTranscript(transcript).split('\n\n').filter((message) => message.trim() !== '');

/**
 * Split items into the fewest chunks of at most maxSize, sized as evenly as
 * possible (1938 items at 100 → 20 chunks of 96-97, not 19 of 100 plus 38).
 * maxSize at or above items.length gives one chunk.
 * @template T
 * @param {T[]} items
 * @param {number} maxSize
 * @returns {T[][]}
 */
export function splitEvenly(items, maxSize) {
    if (items.length === 0) return [];
    const count = Math.ceil(items.length / maxSize);
    const chunks = [];
    for (let i = 0; i < count; i++) {
        const start = Math.round((i * items.length) / count);
        const end = Math.round(((i + 1) * items.length) / count);
        chunks.push(items.slice(start, end));
    }
    return chunks;
}

/**
 * Divide the transcript into chunks of at most chunkSize messages
 * (CHUNK_SIZE setting by default). Every message lands in exactly one chunk.
 */
export const divideTranscriptIntoChunks = (transcript, chunkSize = setting('chunkSize')) =>
    splitEvenly(transcriptMessages(transcript), chunkSize);

/**
 * Yields each chunk's prompt text: the whole previous chunk (for context),
 * then this chunk.
 */
export function* generateTranscriptChunks(transcript, chunkSize = setting('chunkSize')) {
  const chunks = divideTranscriptIntoChunks(transcript, chunkSize);
  console.log(`Total chunks: ${chunks.length}`);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const previousMessages = i > 0 ? chunks[i - 1] : [];
    const chunkText = previousMessages.length
      ? `${previousMessages.join('\n\n')}\n\n${chunk.join('\n\n')}`
      : chunk.join('\n\n');
    // console.log(`Chunk: ${chunk}`);
    console.log(`Chunk lines: ${chunkText.split('\n').length}`);
    yield chunkText;
  }
}

