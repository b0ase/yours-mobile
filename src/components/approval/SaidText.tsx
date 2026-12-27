import { Fragment } from 'react';

/**
 * Words with a site's own names in them. Each name (what is in straight quotes, or `name` where it is said without them)
 * is kept in its own <bdi>, so one written right to left can't reorder the wallet's words around it.
 */
export const SaidText = ({ text, name }: { text: string; name?: string }) => (
  <>
    {text.split(/("[^"]*")/).map((part, i) => {
      if (/^".*"$/s.test(part))
        return (
          <Fragment key={i}>
            &quot;<bdi>{part.slice(1, -1)}</bdi>&quot;
          </Fragment>
        );
      const at = name ? part.indexOf(name) : -1;
      return at < 0 || !name ? (
        <Fragment key={i}>{part}</Fragment>
      ) : (
        <Fragment key={i}>
          {part.slice(0, at)}
          <bdi>{name}</bdi>
          {part.slice(at + name.length)}
        </Fragment>
      );
    })}
  </>
);
