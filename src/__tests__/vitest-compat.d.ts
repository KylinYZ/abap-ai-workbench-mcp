declare var jest: Omit<typeof import('vitest').vi, 'fn'> & {
  fn<T extends (...args: any[]) => any = (...args: any[]) => any>(implementation?: T): import('vitest').Mock<T> & T;
};

declare namespace jest {
  type Mock = import('vitest').Mock;
  type Mocked<T> = import('vitest').Mocked<T>;
}
