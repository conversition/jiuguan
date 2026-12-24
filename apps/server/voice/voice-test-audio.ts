/** Optional offset for real-audio fixtures. Invalid values fail rather than
 * accidentally selecting a different region or passing a non-finite timestamp. */
export function voiceTestStartSeconds():number {
  const value=Number(process.env.JG_TEST_VOICE_START_SECONDS??'0');
  if(!Number.isFinite(value)||value<0||!Number.isSafeInteger(value*1000))throw new Error('invalid JG_TEST_VOICE_START_SECONDS');
  return value;
}
