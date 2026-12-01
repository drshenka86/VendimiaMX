export default function LoadError({ message, onRetry }) {
  return (
    <div className="dashboard-alert" role="alert">
      {message}{" "}
      <button type="button" className="table-action" onClick={onRetry}>
        Reintentar
      </button>
    </div>
  );
}
