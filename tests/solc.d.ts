declare module 'solc' {
  export function compile(
    input: string,
    callbacks?: {
      import?: (path: string) => { contents?: string; error?: string };
    }
  ): string;
  const solc: {
    compile: typeof compile;
    version: () => string;
  };
  export default solc;
}
