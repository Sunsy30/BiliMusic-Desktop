import type {LyricStageCluster, LyricStageLine} from './lyricStage'

function StageClusterText({clusters, word}: {readonly clusters: readonly LyricStageCluster[]; readonly word?: number}) {
  return (
    <>
      {clusters.map(cluster => (
        <span key={cluster.index} className="lyric-cluster" data-stage-cluster="" {...(word === undefined ? {} : {'data-stage-word': word})}>
          {cluster.text}
        </span>
      ))}
    </>
  )
}

export function StageLineContent({line, pathMode}: {readonly line: LyricStageLine; readonly pathMode: boolean}) {
  if (pathMode) {
    if (line.words?.length) {
      return (
        <>
          {line.words.flatMap(word =>
            word.clusters.map(cluster => (
              <span key={`${word.index}:${cluster.index}`} className="lyric-cluster stage-cluster" data-stage-cluster="" data-stage-word={word.index}>
                {cluster.text}
              </span>
            ))
          )}
        </>
      )
    }
    return (
      <>
        {line.clusters.map(cluster => (
          <span key={cluster.index} className="lyric-cluster stage-cluster" data-stage-cluster="" data-stage-word={0}>
            {cluster.text}
          </span>
        ))}
      </>
    )
  }
  if (line.words?.length) {
    return (
      <>
        {line.words.map(word => (
          <span key={word.index} className="lyric-word stage-word" data-stage-word={word.index}>
            <StageClusterText clusters={word.clusters} />
          </span>
        ))}
      </>
    )
  }
  return (
    <span className="lyric-word stage-word" data-stage-word={0}>
      <StageClusterText clusters={line.clusters} />
    </span>
  )
}
