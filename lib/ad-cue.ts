// Advertising text burned into the video (a sponsor line, an app promotion). The translation prompt (BATCH_SYSTEM in
// lib/llm.ts) asks the model to answer such a line with AD_REPLY instead of translating it; lib/translate.ts stores
// AD_CUE_TEXT as the cue's text, so viewers see that an ad is on screen rather than nothing. Dubbing does not read it
// (lib/dub.ts). Other text that is not dialogue (watermarks, channel names, content warnings) is still dropped ("-").
//
// AD_CUE_TEXT is stored in the episode like any translation, so it is shown, edited and exported (SRT/VTT) as one.

/** What the model returns for a line that is only an ad. */
export const AD_REPLY = '[QC]';

/** The cue text shown for an ad line. Vietnamese: the only output language. */
export const AD_CUE_TEXT = '[Quảng cáo]';

/** True for the model's ad answer, tolerating case, spaces and the spelled-out forms. */
export function isAdReply(reply: string): boolean {
  return /^\[\s*(?:qc|quảng cáo|quang cao|ads?)\s*\]$/iu.test(reply.trim());
}

/** True for a cue whose text is the ad note. */
export function isAdCue(text: string | undefined): boolean {
  return text?.trim() === AD_CUE_TEXT;
}
