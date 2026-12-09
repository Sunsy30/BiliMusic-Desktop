func shouldRecoverDucking(
    prompted: Bool,
    playing: Bool,
    interrupted: Bool,
    otherAudioPlaying: Bool,
    secondaryAudioSilenced: Bool
) -> Bool {
    prompted && playing && !interrupted && !otherAudioPlaying && !secondaryAudioSilenced
}
