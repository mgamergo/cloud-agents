import { useQuery } from "@tanstack/react-query";
import { Navigate, useParams } from "react-router";
import { getTask, requestMessage } from "../api";
import { Page } from "../components/Page";
import { Empty } from "../ui/Empty";

/** A task is shown through its latest attempt; this keeps existing /tasks/:id links working. */
export function TaskRedirect() {
  const { taskId = "" } = useParams();
  const task = useQuery({ queryKey: ["task", taskId], queryFn: ({ signal }) => getTask(taskId, signal) });
  const latest = task.data?.runs.at(-1);
  if (latest) return <Navigate to={`/runs/${latest.id}`} replace />;
  return (
    <Page title="Task" bar={<h1 className="text-sm font-medium">Task</h1>}>
      <Empty>
        {task.isError ? (
          <span role="alert">{requestMessage(task.error, "Could not load the task.")}</span>
        ) : (
          <span role="status">Loading task…</span>
        )}
      </Empty>
    </Page>
  );
}
